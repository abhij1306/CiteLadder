import { randomUUID } from 'node:crypto';

import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { evaluateAlerts } from '../src/alerts/evaluation.ts';
import { policy } from '../src/config.ts';
import { CONFIGURATION, perceptionReads } from './perception-read-fixtures.ts';
import type { Tenant } from './visibility-fixtures.ts';

const { db, fixtures, answer } = perceptionReads();

afterEach(() => fixtures.cleanup());
afterAll(() => db.destroy());

const scopeOf = (t: Tenant) => ({ workspaceId: t.workspaceId, projectId: t.projectId });

async function perceivedAudit(t: Tenant, input: { labels: string[]; minutes: number }) {
  const auditId = await fixtures.audit(t, { configuration: CONFIGURATION });
  await db
    .updateTable('audits')
    .set({ created_at: new Date(Date.now() - input.minutes * 60_000) })
    .where('id', '=', auditId)
    .execute();
  for (const label of input.labels)
    await answer(t, auditId, {
      outcome: 'classified',
      entities: [{ name: 'Acme', kind: 'brand', label }],
    });
  return auditId;
}

async function candidate(t: Tenant, auditId: string, name: string) {
  await db
    .insertInto('observed_entity_candidates')
    .values({
      id: randomUUID(),
      workspace_id: t.workspaceId,
      project_id: t.projectId,
      audit_id: auditId,
      kind: 'named_in_answers',
      name,
      domain: null,
      name_key: name.toLowerCase(),
      qualification_reason: 'named',
      prompt_count: 2,
      engine_count: 1,
      engine_total: 1,
      citation_count: null,
      market_relevant: true,
      analyzer_version: 'test',
      source_analysis_ids: JSON.stringify([]),
      source_artifact_ids: JSON.stringify([]),
      status: policy.audits.observed_competitors.status_pending,
      created_at: new Date(),
    })
    .execute();
}

describe('perception alert rules', () => {
  it('raises a sentiment shift and each competitor unseen in earlier audits once', async () => {
    const t = await fixtures.tenant();
    const previous = await perceivedAudit(t, {
      labels: ['positive', 'positive', 'neutral', 'positive', 'negative'],
      minutes: 60,
    });
    await candidate(t, previous, 'Rival One');
    const current = await perceivedAudit(t, {
      labels: ['negative', 'negative', 'neutral', 'negative', 'positive'],
      minutes: 1,
    });
    await candidate(t, current, 'Rival One');
    await candidate(t, current, 'Rival Two');
    const source = { source_kind: 'audit', source_id: current, phase: 'perception' } as const;

    await evaluateAlerts(db, scopeOf(t), source);
    await candidate(t, current, 'Rival Three');
    await evaluateAlerts(db, scopeOf(t), source);
    expect(await evaluateAlerts(db, scopeOf(t), source)).toEqual([]);

    const rows = await db
      .selectFrom('alerts')
      .select(['rule_kind', 'detail'])
      .where('workspace_id', '=', t.workspaceId)
      .execute();
    const sorted = rows
      .map((row) => [row.rule_kind, row.detail])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    expect(sorted).toEqual([
      [
        'new_competitor',
        {
          kind: 'new_competitor',
          audit_id: current,
          names: ['Rival Three'],
          total: 1,
          threshold: null,
        },
      ],
      [
        'new_competitor',
        {
          kind: 'new_competitor',
          audit_id: current,
          names: ['Rival Two'],
          total: 1,
          threshold: null,
        },
      ],
      [
        'sentiment_shift',
        { kind: 'sentiment_shift', audit_id: current, previous: 20, current: 60, threshold: 15 },
      ],
    ]);
  });
});
