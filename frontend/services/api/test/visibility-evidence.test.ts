import { afterAll, expect, it } from 'vitest';

import { getVisibilityEvidence } from '../src/visibility/evidence.ts';
import type { ExecutionInput } from './visibility-fixtures.ts';
import { visibilityReads } from './visibility-read-support.ts';

const { db, fixtures } = visibilityReads();

afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

it('reads only the query availability of a provider response for a list of answers', async () => {
  const tenant = await fixtures.tenant();
  const auditId = await fixtures.audit(tenant);
  const answered = (minute: number, input: Partial<ExecutionInput>) =>
    fixtures.execution(tenant, {
      auditId,
      ...input,
      analysis: { ...input.analysis, createdAt: new Date(Date.UTC(2026, 2, 1, 10, minute)) },
    });
  await answered(1, { engine: 'chatgpt', taskEvents: [{ query: 'crm pricing' }] });
  await answered(2, { engine: 'gemini', analysis: { searchUsed: true, searchQueryCount: 2 } });
  await answered(3, {
    engine: 'chatgpt_search',
    providerMetadata: { fanout_availability: 'unavailable', body: 'stored response' },
  });
  const columns = new Set<string>();
  const watched = db.withPlugin({
    transformQuery: ({ node }) => node,
    transformResult: async ({ result }) => {
      for (const row of result.rows) for (const column of Object.keys(row)) columns.add(column);
      return result;
    },
  });
  const evidence = await getVisibilityEvidence(
    watched,
    {
      workspaceId: tenant.workspaceId,
      projectId: tenant.projectId,
      marketId: null,
      auditId,
      auditIds: null,
      logicalEngine: null,
      topicId: null,
      fromAt: null,
      toAt: null,
      cohort: 'core',
    },
    {
      promptId: null,
      outcome: null,
      competitor: null,
      domain: null,
      url: null,
      cursor: null,
      asOf: null,
      limit: 50,
    },
  );
  expect(evidence.items.map((item) => [item.logical_engine, item.state])).toEqual([
    ['chatgpt_search', 'unavailable'],
    ['gemini', 'count_only'],
    ['chatgpt', 'queries_available'],
  ]);
  expect(columns).toContain('request_snapshot');
  expect(columns).not.toContain('provider_metadata');
});
