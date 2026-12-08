import { afterAll, expect, it } from 'vitest';

import { record } from '../src/db/json.ts';
import { route, visibilityReads } from './visibility-read-support.ts';

const { db, fixtures, get, measuredRun } = visibilityReads();

afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

it('resolves selection_mode to the runs and baseline GET /visibility names, answering as the named read does', async () => {
  const tenant = await fixtures.tenant();
  const outsider = await fixtures.tenant();
  await fixtures.brand(tenant.projectId, 'Acme Corp', true);
  const complete = {
    total_completed: 1,
    brand_mention_count: 0,
    brand_mention_rate: 0,
    coverage: { requested: 1, failed: 0, not_run: 0 },
  };
  const run = async (completedAt: string, urls: string[]) => {
    const auditId = await measuredRun(tenant, completedAt, complete);
    const citations = urls.map((url) => ({ url }));
    await fixtures.execution(tenant, { auditId, analysis: { citations } });
    await fixtures.sourceAggregates(tenant, auditId);
    return auditId;
  };
  const baseline = await run('2026-02-01T00:00:00Z', [
    'https://falling.example/a',
    'https://steady.example/a',
  ]);
  const current = await run('2026-03-01T00:00:00Z', [
    'https://rising.example/a',
    'https://steady.example/a',
  ]);
  await measuredRun(outsider, '2026-04-01T00:00:00Z', complete);

  const latest = await get(tenant, route(tenant), { selection_mode: 'latest' });
  expect(latest.body).toMatchObject({
    audit_id: current,
    comparison: { status: 'comparable', baseline_audit_ids: [baseline] },
  });
  const window = { from: '2026-01-15T00:00:00Z', to: '2026-03-15T00:00:00Z' };
  const range = await get(tenant, route(tenant), { selection_mode: 'range', ...window });
  expect(range.body.source_audit_ids).toEqual([baseline, current]);

  const reads: [string, Record<string, string>][] = [
    ['/sources', { as_of: '2026-06-01T00:00:00Z' }],
    ['/sources', { dimension: 'url', domain: 'steady.example', as_of: '2026-06-01T00:00:00Z' }],
    ['/sources/series', { dimension: 'url' }],
    ['/sources/url', { url: 'https://steady.example/a' }],
    ['/sources/near-misses', {}],
  ];
  const selections: Record<string, string | string[]>[][] = [
    [{ selection_mode: 'latest' }, { audit_id: current }, { baseline_audit_ids: [baseline] }],
    [{ selection_mode: 'range', ...window }, { audit_ids: [baseline, current] }, {}],
  ];
  for (const [selection, named, compared] of selections) {
    for (const [suffix, extra] of reads) {
      const resolved = await get(tenant, route(tenant, suffix), { ...selection, ...extra });
      const explicit = await get(tenant, route(tenant, suffix), {
        ...named,
        ...(suffix === '/sources' ? compared : {}),
        ...extra,
      });
      expect([suffix, resolved.status, resolved.body]).toEqual([suffix, 200, explicit.body]);
    }
  }
  const sources = await get(tenant, route(tenant, '/sources'), { selection_mode: 'latest' });
  expect(sources.body).toMatchObject({ comparison_status: 'comparable', total: 2 });

  const foreign = await get(outsider, route(tenant, '/sources'), { selection_mode: 'latest' });
  expect([foreign.status, record(foreign.body.error).message]).toEqual([404, 'Project not found']);
  const mixed = await get(tenant, route(tenant, '/sources'), {
    selection_mode: 'latest',
    audit_ids: [current],
  });
  expect(mixed.status).toBe(422);
});
