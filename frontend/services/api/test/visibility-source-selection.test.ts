import { sql } from 'kysely';
import { afterAll, expect, it } from 'vitest';

import type { Database } from '../src/db/database.ts';
import { record } from '../src/db/json.ts';
import { getCompetitorFocus } from '../src/visibility/competitor-focus.ts';
import { getSourceSeries } from '../src/visibility/source-series.ts';
import { asOwner } from './support.ts';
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

it('ranks sources by the answers citing them and counts an answer once in Other', async () => {
  const crowded = await fixtures.tenant();
  const february = await fixtures.audit(crowded, {
    completedAt: new Date('2026-02-01T08:00:00Z'),
  });
  const march = await fixtures.audit(crowded, { completedAt: new Date('2026-03-01T08:00:00Z') });
  const answer = (auditId: string, promptIndex: number, cited: Record<string, number>) =>
    fixtures.execution(crowded, {
      auditId,
      promptIndex,
      analysis: {
        citations: Object.entries(cited).flatMap(([name, times]) =>
          Array.from({ length: times }, () => ({
            url: `https://${name}.example/`,
            domain: `${name}.example`,
            isOwned: name === 'own',
            sourceClass: name === 'a' ? 'community' : 'editorial_third_party',
          })),
        ),
      },
    });
  await answer(february, 0, { a: 6, b: 5, c: 4, d: 3, own: 1 });
  await answer(february, 1, { own: 1 });
  await answer(february, 2, { f: 1 });
  await answer(february, 3, { a: 1 });
  await answer(march, 0, { a: 1 });
  const read = async (query: Record<string, string>) =>
    (await get(crowded, route(crowded, '/sources/series'), { granularity: 'month', ...query }))
      .body;

  const all = await read({});
  expect(
    (all.series as { key: string; named: boolean }[]).map(({ key, named }) => [key, named]),
  ).toEqual([
    ['a.example', true],
    ['own.example', true],
    ['b.example', true],
    ['c.example', false],
    ['d.example', false],
  ]);
  expect(all.other).toEqual([
    { at: '2026-02-01T00:00:00Z', responses: 2, share: 0.5 },
    { at: '2026-03-01T00:00:00Z', responses: 0, share: 0 },
  ]);
  const editorial = await read({ source_type: 'editorial_third_party', limit: '1' });
  expect(editorial.other).toEqual([
    { at: '2026-02-01T00:00:00Z', responses: 2, share: 0.5 },
    { at: '2026-03-01T00:00:00Z', responses: 0, share: 0 },
  ]);
  expect((await read({ source_type: 'community' })).other).toBeNull();
});

it('reads a run’s answers and citations once per count when the planner has only nested loops to offer', async () => {
  const hosts = Array.from({ length: 12 }, (_, index) => `site${index}.example`);
  const measuredCustomer = async () => {
    const tenant = await fixtures.tenant();
    await fixtures.competitor(tenant.projectId, { name: 'Globex' });
    const auditId = await fixtures.audit(tenant);
    for (let promptIndex = 0; promptIndex < 8; promptIndex += 1)
      await fixtures.execution(tenant, {
        auditId,
        promptIndex,
        analysis: {
          competitorMentions: ['Globex'],
          citations: hosts.map((domain) => ({ url: `https://${domain}/`, domain })),
        },
      });
    return { tenant, auditId };
  };
  await measuredCustomer();
  await asOwner((owner) =>
    sql`analyze audits, audit_prompt_snapshots, audit_tasks, response_analyses, citations`.execute(
      owner,
    ),
  );
  const { tenant, auditId } = await measuredCustomer();
  const selection = {
    workspaceId: tenant.workspaceId,
    projectId: tenant.projectId,
    marketId: null,
    auditId,
    auditIds: null,
    logicalEngine: null,
    cohort: 'all',
    fromAt: null,
    toAt: null,
  };
  const rowsRead = (read: (trx: Database) => Promise<unknown>) =>
    db.transaction().execute(async (trx) => {
      await sql`select set_config(name, 'off', true)
        from unnest(array['enable_hashjoin', 'enable_mergejoin', 'enable_seqscan']) name`.execute(
        trx,
      );
      const counted = async () =>
        (
          await sql<{ rows: number }>`
            select (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::int as rows
            from pg_stat_xact_user_tables where relname in ('citations', 'response_analyses')
            order by relname`.execute(trx)
        ).rows.map((table) => table.rows);
      const before = await counted();
      const result = await read(trx);
      return { result, rows: (await counted()).map((rows, index) => rows - before[index]!) };
    });

  const series = await rowsRead((trx) =>
    getSourceSeries(trx, selection, {
      dimension: 'domain',
      granularity: 'day',
      domain: null,
      sourceClass: null,
      limit: 5,
    }),
  );
  expect(series.result).toMatchObject({ bucket_responses: [8] });
  expect(series.rows).toEqual([2 * 96, 3 * 8]);
  const focus = await rowsRead((trx) => getCompetitorFocus(trx, selection, 'Globex'));
  expect(focus.result).toMatchObject({ answers: 8, sources_total: 12 });
  expect(focus.rows).toEqual([96, 3 * 8]);
});
