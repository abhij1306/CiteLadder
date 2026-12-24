import { randomUUID } from 'node:crypto';

import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { auditRuntime } from '../src/audits/config.ts';
import { readFrozenSearchRequest } from '../src/audits/frozen-configuration.ts';
import { transitionAudit } from '../src/audits/state.ts';
import { createConnection } from '../src/providers/connections.ts';
import { createConnectionInput } from '../src/providers/inputs.ts';
import { probeConnection } from '../src/providers/probes.ts';
import { addKeywords, importKeywords, stopKeyword } from '../src/rank-tracking/keywords.ts';
import { rankHistory, rankTracking } from '../src/rank-tracking/reads.ts';
import { runRankCheck } from '../src/rank-tracking/runs.ts';
import { readRankSerp } from '../src/rank-tracking/serp.ts';
import { drainWorkspace } from './analytics-drain.ts';
import { auditTenant, auditTestKey } from './audit-fixtures.ts';
import serp from './fixtures/rank-tracking/serp.json' with { type: 'json' };
import { testDatabase } from './support.ts';
import { VisibilityFixtures } from './visibility-fixtures.ts';

const db = testDatabase();
const fixtures = new VisibilityFixtures(db);
const runtime = auditRuntime({});
const PAGE = 'https://acme.example/trail';

afterEach(() => fixtures.cleanup());
afterAll(() => db.destroy());

type Serp = { acmeAt: number | null; aio: 'cited' | 'not_cited' | 'absent' };

function serpOf({ acmeAt, aio }: Serp) {
  const [page] = serp.result;
  const items = page!.items.flatMap((item): unknown[] => {
    if (item.type === 'organic' && item.url?.includes('acme.example')) return [];
    if (item.type !== 'ai_overview') return [item];
    if (aio === 'absent') return [];
    return [{ ...item, items: aio === 'cited' ? item.items : item.items!.slice(0, 1) }];
  });
  const acme =
    acmeAt === null
      ? []
      : [{ type: 'organic', rank_group: acmeAt, rank_absolute: acmeAt + 2, url: PAGE }];
  return { ...serp, result: [{ ...page, items: [...items, ...acme] }] };
}

const roster = {
  owned: new Set(['acme.example']),
  competitors: [
    { id: 'rival', name: 'Rival', domains: new Set(['rival.example']) },
    { id: 'ghost', name: 'Ghost', domains: new Set(['ghost.example']) },
  ],
};

describe('reading a recorded Google SERP', () => {
  it('takes the best organic rank per roster domain and whether the AI Overview cites the brand', () => {
    expect(readRankSerp(serp, roster)).toEqual({
      kind: 'read',
      position: 3,
      url: PAGE,
      aio: { kind: 'cited', url: PAGE },
      competitors: [
        {
          competitor_id: 'rival',
          name: 'Rival',
          position: 1,
          url: 'https://www.rival.example/trail',
        },
        { competitor_id: 'ghost', name: 'Ghost', position: null, url: null },
      ],
    });
    expect(readRankSerp(serpOf({ acmeAt: null, aio: 'not_cited' }), roster)).toMatchObject({
      position: null,
      url: null,
      aio: { kind: 'not_cited' },
    });
    expect(readRankSerp(serpOf({ acmeAt: 12, aio: 'absent' }), roster)).toMatchObject({
      position: 12,
      aio: { kind: 'absent' },
    });
    expect(readRankSerp({ ...serp, status_code: 40103 }, roster)).toEqual({ kind: 'unreadable' });
  });

  const hidden = 'https://google.com/goto?url=CAESabc';
  const withItem = (item: Record<string, unknown>, aio: Serp['aio'] = 'absent') => {
    const page = serpOf({ acmeAt: null, aio });
    return {
      ...page,
      result: page.result.map((result) => ({
        ...result,
        items: [
          ...result.items,
          { type: 'organic', rank_group: 5, url: hidden, domain: 'google.com', ...item },
        ],
      })),
    };
  };

  it('names a result behind a Google redirect only from its site address', () => {
    expect(
      readRankSerp(withItem({ breadcrumb: 'https://www.acme.example › trail' }), roster),
    ).toMatchObject({ position: 5, url: 'https://www.acme.example' });
    expect(readRankSerp(withItem({ domain: 'acme.example' }), roster)).toMatchObject({
      position: 5,
      url: 'https://acme.example',
    });
    expect(
      readRankSerp(withItem({ breadcrumb: 'https://other.example › trail' }), roster),
    ).toMatchObject({ position: null, url: null });
    expect(readRankSerp(withItem({ breadcrumb: 'Acme', title: 'Acme' }), roster)).toEqual({
      kind: 'unreadable',
    });
  });

  it('drops a rival that may be the unnamed result instead of calling it unranked', () => {
    const page = serpOf({ acmeAt: 3, aio: 'absent' });
    const items = [{ type: 'organic', rank_group: 7, url: hidden, domain: 'google.com' }];
    const read = readRankSerp(
      {
        ...page,
        result: page.result.map((result) => ({
          ...result,
          items: [
            ...result.items.filter((item) => !JSON.stringify(item).includes('rival.example')),
            ...items,
          ],
        })),
      },
      roster,
    );
    expect(read).toMatchObject({ kind: 'read', position: 3, competitors: [] });
  });

  it('never says the AI Overview left you out while its sources are hidden', () => {
    const page = serpOf({ acmeAt: 3, aio: 'not_cited' });
    const text = JSON.stringify(page)
      .replaceAll('https://runner.example/trail', hidden)
      .replaceAll(
        '"domain":"runner.example"',
        '"domain":"google.com","breadcrumb":"https://runner.example"',
      );
    expect(readRankSerp(JSON.parse(text), roster)).toMatchObject({
      position: 3,
      aio: { kind: 'unresolved' },
    });
  });
});

async function tenant() {
  const t = await auditTenant(db, fixtures);
  const connection = await createConnection(
    db,
    t.workspaceId,
    t.userId,
    createConnectionInput.parse({
      transport_provider: 'dataforseo',
      api_login: `rank-${randomUUID()}@example.com`,
      api_password: 'test',
      routes: [{ logical_engine: 'google_ai_overview' }],
    }),
    auditTestKey,
    runtime.providers,
  );
  await probeConnection(
    db,
    t.workspaceId,
    connection.id,
    auditTestKey,
    runtime.providers,
    async () => ({
      status: 200,
      body: { status_code: 20000, tasks: [] },
    }),
  );
  await fixtures.competitor(t.projectId, { name: 'Rival', domains: ['rival.example'] });
  return { ...t, scope: { workspaceId: t.workspaceId, projectId: t.projectId } };
}

type Tenant = Awaited<ReturnType<typeof tenant>>;

async function checked(t: Tenant, pages: Record<string, Serp>) {
  const run = await runRankCheck(db, t.scope, runtime);
  const tasks = await db
    .selectFrom('audit_tasks as t')
    .innerJoin('audit_prompt_snapshots as s', (join) =>
      join.onRef('s.audit_id', '=', 't.audit_id').onRef('s.prompt_index', '=', 't.prompt_index'),
    )
    .select(['t.id', 't.audit_id', 't.request_snapshot', 's.text'])
    .where('t.workspace_id', '=', t.workspaceId)
    .where('t.audit_id', 'in', run.audit_ids)
    .execute();
  for (const task of tasks) {
    const artifactId = randomUUID();
    await db
      .insertInto('raw_response_artifacts')
      .values({
        id: artifactId,
        workspace_id: t.workspaceId,
        audit_id: task.audit_id,
        task_id: task.id,
        logical_engine: 'google_ai_overview',
        transport_provider: 'dataforseo',
        transport_model: 'serp',
        answer_text: '',
        search_used: false,
        finish_reason: 'unknown',
        provider_metadata: JSON.stringify({ raw_response: serpOf(pages[task.text]!) }),
        created_at: new Date(),
      })
      .execute();
    await db
      .updateTable('audit_tasks')
      .set({ status: 'succeeded', result_artifact_id: artifactId, completed_at: new Date() })
      .where('id', '=', task.id)
      .execute();
  }
  for (const auditId of run.audit_ids) {
    await db
      .updateTable('audits')
      .set((eb) => ({ completed_count: eb.ref('requested_count'), completed_at: new Date() }))
      .where('id', '=', auditId)
      .execute();
    await db.transaction().execute(async (trx) => {
      for (const step of ['running', 'analyzing', 'reporting', 'completed'])
        await transitionAudit(trx, t.workspaceId, auditId, step, new Date());
    });
  }
  const deriving = (await rankTracking(db, t.scope)).running;
  await drainWorkspace(db, t.workspaceId, { owner: `rank-${randomUUID()}` });
  return { run, tasks, deriving };
}

describe('rank tracking', () => {
  it('checks each keyword through the SERP task and keeps not run apart from not ranked', async () => {
    const t = await tenant();
    expect(
      await addKeywords(db, t.scope, {
        keywords: ['Trail running shoes', 'carbon racers', 'trail  RUNNING shoes'],
        market_id: null,
        device: 'desktop',
        userId: t.userId,
      }),
    ).toEqual({ added: 2, existing: 0, rejected: [] });
    const { run, tasks, deriving } = await checked(t, {
      'Trail running shoes': { acmeAt: 3, aio: 'cited' },
      'carbon racers': { acmeAt: null, aio: 'absent' },
    });
    expect(run.checks).toBe(2);
    expect(deriving).toBe(true);
    expect(
      tasks.map((task) => {
        const frozen = readFrozenSearchRequest(task.request_snapshot);
        return [frozen.device, frozen.request_settings];
      }),
    ).toEqual([
      ['desktop', { depth: 100 }],
      ['desktop', { depth: 100 }],
    ]);
    await addKeywords(db, t.scope, {
      keywords: ['trail shoes for women'],
      market_id: null,
      device: 'mobile',
      userId: t.userId,
    });
    const view = await rankTracking(db, t.scope);
    expect(view.running).toBe(false);
    expect(view.keywords.map((row) => [row.keyword, row.device, row.latest])).toEqual([
      [
        'carbon racers',
        'desktop',
        {
          kind: 'observed',
          checked_at: expect.any(String),
          position: null,
          url: null,
          aio: { kind: 'absent' },
          competitors: [expect.objectContaining({ position: 1 })],
        },
      ],
      [
        'Trail running shoes',
        'desktop',
        {
          kind: 'observed',
          checked_at: expect.any(String),
          position: 3,
          url: PAGE,
          aio: { kind: 'cited', url: PAGE },
          competitors: [
            {
              competitor_id: expect.any(String),
              name: 'Rival',
              position: 1,
              url: 'https://www.rival.example/trail',
            },
          ],
        },
      ],
      ['trail shoes for women', 'mobile', { kind: 'not_run' }],
    ]);
    expect(view.summary).toEqual({
      tracked: 3,
      not_run: 1,
      failed: 0,
      observed: 2,
      ranked: 1,
      in_top: 1,
      aio_shown: 1,
      aio_cited: 1,
      aio_unresolved: 0,
      average_position: 3,
    });
    expect(view.trend).toEqual([
      { date: expect.any(String), checked: 2, ranked: 1, average_position: 3 },
    ]);
    const racers = view.keywords.find((row) => row.keyword === 'carbon racers')!;
    await stopKeyword(db, t.scope, racers.id);
    const stopped = await rankTracking(db, t.scope);
    expect(stopped.keywords.map((row) => row.keyword)).toEqual([
      'Trail running shoes',
      'trail shoes for women',
    ]);
    expect(stopped.trend).toEqual([
      { date: expect.any(String), checked: 1, ranked: 1, average_position: 3 },
    ]);
    expect(
      (await rankHistory(db, { ...t.scope, keywordId: racers.id })).checks.map((c) => c.kind),
    ).toEqual(['observed']);
    expect(
      await addKeywords(db, t.scope, {
        keywords: ['Carbon Racers'],
        market_id: null,
        device: 'desktop',
        userId: t.userId,
      }),
    ).toEqual({ added: 1, existing: 0, rejected: [] });
    const resumed = (await rankTracking(db, t.scope)).keywords.find((row) => row.id === racers.id);
    expect(resumed?.latest).toMatchObject({ kind: 'observed', position: null });
  });

  it('opens an Action when a keyword leaves the top 10 or loses its AI Overview citation', async () => {
    const t = await tenant();
    await addKeywords(db, t.scope, {
      keywords: ['trail shoes', 'hiking boots'],
      market_id: null,
      device: 'desktop',
      userId: t.userId,
    });
    await checked(t, {
      'trail shoes': { acmeAt: 3, aio: 'cited' },
      'hiking boots': { acmeAt: 5, aio: 'cited' },
    });
    const live = () =>
      db
        .selectFrom('opportunities')
        .select(['rule_id', 'target_url'])
        .where('workspace_id', '=', t.workspaceId)
        .where('superseded_at', 'is', null)
        .orderBy('rule_id')
        .execute();
    expect(await live()).toEqual([]);
    await checked(t, {
      'trail shoes': { acmeAt: 14, aio: 'cited' },
      'hiking boots': { acmeAt: 5, aio: 'not_cited' },
    });
    expect(await live()).toEqual([
      { rule_id: 'rank_aio_citation_lost', target_url: PAGE },
      { rule_id: 'rank_keyword_dropped', target_url: PAGE },
    ]);
    const actions = await db
      .selectFrom('actions')
      .select(['target_url', 'member_opportunity_ids'])
      .where('workspace_id', '=', t.workspaceId)
      .execute();
    expect(
      actions.map((action) => [
        action.target_url,
        (action.member_opportunity_ids as string[]).length,
      ]),
    ).toEqual([[PAGE, 2]]);
    const trail = (await rankTracking(db, t.scope)).keywords.find(
      (row) => row.keyword === 'trail shoes',
    )!;
    expect(
      (await rankHistory(db, { ...t.scope, keywordId: trail.id })).checks.map(
        (check) => check.kind === 'observed' && check.position,
      ),
    ).toEqual([14, 3]);
    await stopKeyword(db, t.scope, trail.id);
    await drainWorkspace(db, t.workspaceId, { owner: `rank-${randomUUID()}` });
    expect(await live()).toEqual([{ rule_id: 'rank_aio_citation_lost', target_url: PAGE }]);
  });

  it('keeps keyword lists inside their workspace and imports CSV keywords once', async () => {
    const [own, other] = [await tenant(), await tenant()];
    expect(
      await importKeywords(db, own.scope, {
        csv: 'keyword\nTrail shoes\n"trail shoes"\nhiking boots\n',
        market_id: null,
        device: 'desktop',
        userId: own.userId,
      }),
    ).toEqual({ added: 2, existing: 0, rejected: [] });
    await expect(
      importKeywords(db, own.scope, {
        csv: 'keyword\n',
        market_id: null,
        device: 'desktop',
        userId: null,
      }),
    ).rejects.toMatchObject({ status: 422, code: 'rank_csv_empty' });
    const folded = 'ß'.repeat(400);
    expect(
      await addKeywords(db, own.scope, {
        keywords: [folded],
        market_id: null,
        device: 'desktop',
        userId: null,
      }),
    ).toEqual({ added: 0, existing: 0, rejected: [{ keyword: folded, reason: 'too_long' }] });
    const first = (await rankTracking(db, own.scope)).keywords.find(
      (row) => row.keyword === 'Trail shoes',
    );
    expect((await rankTracking(db, other.scope)).keywords).toEqual([]);
    await expect(stopKeyword(db, other.scope, first!.id)).rejects.toMatchObject({ status: 404 });
    await expect(rankHistory(db, { ...other.scope, keywordId: first!.id })).rejects.toMatchObject({
      status: 404,
    });
    await expect(runRankCheck(db, other.scope, runtime)).rejects.toMatchObject({
      code: 'rank_keywords_required',
    });
    const refreshes = () =>
      db
        .selectFrom('analytics_tasks')
        .select('status')
        .where('project_id', '=', own.projectId)
        .where('task_kind', '=', 'opportunity_refresh')
        .execute();
    await db
      .deleteFrom('analytics_tasks')
      .where('project_id', '=', own.projectId)
      .where('task_kind', '=', 'opportunity_refresh')
      .execute();
    const resume = () =>
      addKeywords(db, own.scope, {
        keywords: ['Trail shoes'],
        market_id: null,
        device: 'desktop',
        userId: null,
      });
    await stopKeyword(db, own.scope, first!.id);
    await resume();
    await stopKeyword(db, own.scope, first!.id);
    expect(await refreshes()).toEqual([{ status: 'queued' }]);
    await db
      .updateTable('analytics_tasks')
      .set({ status: 'succeeded' })
      .where('project_id', '=', own.projectId)
      .where('task_kind', '=', 'opportunity_refresh')
      .execute();
    await stopKeyword(db, own.scope, first!.id);
    expect(await refreshes()).toEqual([{ status: 'succeeded' }]);
    expect((await rankTracking(db, own.scope)).keywords.map((row) => row.keyword)).toEqual([
      'hiking boots',
    ]);
  });
});
