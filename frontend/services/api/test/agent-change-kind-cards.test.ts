import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Actor } from '../src/auth/actor.ts';
import { changeKinds } from '../src/changes/kinds.ts';
import { kindCases, type KindScope, type TabledKind } from './change-kind-cases.ts';
import { SiteFixtures } from './site-health-fixtures.ts';
import { testConfig, testDatabase } from './support.ts';

const config = testConfig();
const db = testDatabase(config);
const fixtures = new SiteFixtures(db);
const table = kindCases(db, fixtures);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const owner = (scope: KindScope): Actor => ({
  kind: 'member',
  workspaceId: scope.workspaceId,
  userId: scope.userId,
  role: 'owner',
  scopes: 'all',
});

async function spending(scope: KindScope) {
  const holds: Record<string, number> = {};
  const budgets = await db
    .selectFrom('usage_windows')
    .select(['operation', 'count'])
    .where('subject_hash', '=', createHash('sha256').update(scope.workspaceId).digest('hex'))
    .orderBy('operation')
    .execute();
  return {
    holds,
    budgets: Object.fromEntries(budgets.map((row) => [row.operation, row.count])),
  };
}

async function staged(kind: TabledKind) {
  const arranged = await table[kind].arrange();
  const { scope } = arranged;
  const context = { db, config, workspaceId: scope.workspaceId, projectId: scope.projectId };
  const before = await spending(scope);
  const stage = await changeKinds[kind].stage(
    context,
    owner(scope),
    { id: randomUUID(), projectId: scope.projectId },
    arranged.payload,
  );
  return { scope, before, previewed: await spending(scope), ...stage };
}

const UNDO = { label: 'Undo', value: 'This cannot be undone.' };

const DELETES: [TabledKind, string, { label: string; value: string }[]][] = [
  [
    'delete_topic',
    'Delete a topic',
    [
      { label: 'Topic', value: 'Trail' },
      { label: 'Prompts left without a topic', value: '1' },
      UNDO,
    ],
  ],
  [
    'confirm_topics',
    'Save the topic plan',
    [
      { label: 'Delete', value: 'Trail' },
      { label: 'Prompts left without a topic', value: '1' },
      UNDO,
    ],
  ],
  [
    'delete_prompt_set',
    'Delete a prompt set',
    [
      { label: 'Prompt set', value: 'Set' },
      { label: 'Prompts deleted', value: '1' },
      { label: 'Suggestions deleted', value: '0' },
      { label: 'Audit schedules deleted', value: '0' },
      UNDO,
    ],
  ],
  [
    'delete_prompts',
    'Delete 1 prompt',
    [
      { label: 'Prompt', value: 'Which running shoes suit road use?' },
      { label: 'Audits that asked them', value: '1, kept in history' },
      UNDO,
    ],
  ],
  [
    'remove_competitor',
    'Stop tracking a competitor',
    [{ label: 'Competitor', value: 'Rival' }, UNDO],
  ],
  [
    'remove_market',
    'Remove a market',
    [
      { label: 'Market', value: 'Brazil · Portuguese' },
      { label: 'Audit schedules that drop it', value: '0' },
      UNDO,
    ],
  ],
  [
    'delete_audit_schedule',
    'Delete an audit schedule',
    [
      { label: 'Prompt set', value: 'Set' },
      { label: 'Cadence', value: 'daily' },
      { label: 'Audits it ran', value: '0, kept' },
      UNDO,
    ],
  ],
  [
    'merge_themes',
    'Merge themes',
    [{ label: 'Merge', value: 'Comfort' }, { label: 'Into', value: 'Fit' }, UNDO],
  ],
  ['delete_theme', 'Delete a theme', [{ label: 'Theme', value: 'Comfort' }, UNDO]],
];

it.each(DELETES)(
  '%s names what it deletes, what goes with it and that it cannot be undone',
  async (kind, title, rows) => {
    const { preview } = await staged(kind);
    expect({ title: preview.title, rows: preview.rows }).toEqual({ title, rows });
  },
);

type Spend = Awaited<ReturnType<typeof spending>>;
const nothing: Spend = { holds: {}, budgets: {} };

const METERED: [TabledKind, string, Spend | null][] = [
  ['generate_prompts', 'Up to 3 model calls on your own model key', null],
  ['refresh_logos', "One of the day's logo refreshes", null],
  [
    'rerun_audit_failures',
    '3 prompt runs for 3 answers, with your own provider keys',
    { holds: {}, budgets: { 'audit.provider_tasks': 3 } },
  ],
  [
    'start_crawl',
    'Page fetches use your own site crawl; nothing is metered',
    {
      holds: {},
      budgets: { 'site_health.full_crawl': 1 },
    },
  ],
  [
    'rerun_page',
    'Page fetches use your own site crawl; nothing is metered',
    { holds: {}, budgets: { 'site_health.page_crawl': 1 } },
  ],
  [
    'rerun_issue_group',
    'Page fetches use your own site crawl; nothing is metered',
    { holds: {}, budgets: { 'site_health.page_crawl': 1 } },
  ],
  [
    'start_link_analysis',
    "One of the day's internal-link analyses",
    { holds: {}, budgets: { 'internal_links.analysis': 1 } },
  ],
  ['analyze_page', 'Agent usage for the analysis, as for a chat message', nothing],
  ['confirm_keyword_run', '1 DataForSEO call on your own DataForSEO key, about $0.04', nothing],
  ['generate_buyer_prompts', 'Up to 1 model call on your own model key', null],
  [
    'discover_commerce_competitors',
    "1 competitor discovery from the day's allowance; no AI credits",
    { holds: {}, budgets: { 'commerce.competitor_discovery': 1 } },
  ],
  [
    'start_brand_discovery',
    "One of the day's brand discoveries; no AI credits",
    { holds: {}, budgets: { 'brand_discovery.create': 1 } },
  ],
  [
    'rerun_brand_discovery',
    "One of the day's brand discoveries; no AI credits",
    { holds: {}, budgets: { 'brand_discovery.create': 1 } },
  ],
  [
    'sync_performance',
    "1 on-demand sync from the workspace's sync allowance",
    { holds: {}, budgets: { 'integrations.sync.on_demand': 1 } },
  ],
  [
    'sync_integration',
    "1 on-demand sync from the workspace's sync allowance",
    { holds: {}, budgets: { 'integrations.sync.on_demand': 1 } },
  ],
];

it.each(METERED)(
  '%s shows its spend on the card and holds or spends nothing until the click',
  async (kind, spend, clicked) => {
    const { scope, before, previewed, preview, payload } = await staged(kind);
    expect(preview.spend).toBe(spend);
    expect(previewed).toEqual(before);
    if (!clicked) return;
    const change = { id: randomUUID(), projectId: scope.projectId };
    await db
      .transaction()
      .execute((trx) => changeKinds[kind].confirm(trx, config, owner(scope), change, payload));
    const after = await spending(scope);
    const added = (field: keyof Spend) =>
      Object.fromEntries(
        Object.entries(after[field]).flatMap(([key, value]) => {
          const grown = value - (before[field][key] ?? 0);
          return grown ? [[key, grown]] : [];
        }),
      );
    expect({ holds: added('holds'), budgets: added('budgets') }).toEqual(clicked);
  },
);

it('start_crawl says in plain words when the crawl ignores robots.txt, chosen or inherited', async () => {
  const { scope } = await table.start_crawl.arrange();
  const robots = async (payload: Record<string, unknown>) => {
    const { preview } = await changeKinds.start_crawl.stage(
      { db, config, workspaceId: scope.workspaceId, projectId: scope.projectId },
      owner(scope),
      { id: randomUUID(), projectId: scope.projectId },
      payload,
    );
    return preview.rows.find((row) => row.label === 'robots.txt')?.value;
  };
  expect(await robots({})).toBe('Followed');
  expect(await robots({ robots: 'ignore' })).toBe(
    'Ignored: the crawl also fetches pages robots.txt disallows. Your click records this as your decision.',
  );
  await db
    .updateTable('site_crawls')
    .set({
      configuration: sql`coalesce(configuration, '{}'::jsonb) || ${JSON.stringify({
        robots: 'ignore',
        robots_decision: {
          user_id: scope.userId,
          email: 'owner@example.com',
          decided_at: new Date().toISOString(),
        },
      })}::jsonb`,
    })
    .where('workspace_id', '=', scope.workspaceId)
    .execute();
  expect(await robots({})).toBe(
    'Ignored, as decided for the last crawl: the crawl also fetches pages robots.txt disallows.',
  );
  expect(await robots({ robots: 'respect' })).toBe('Followed');
});

it('rerun_audit_failures quotes no spend once the failed answers are already queued', async () => {
  const arranged = await table.rerun_audit_failures.arrange();
  const { scope, payload } = arranged;
  const context = { db, config, workspaceId: scope.workspaceId, projectId: scope.projectId };
  const change = () => ({ id: randomUUID(), projectId: scope.projectId });
  const stage = () =>
    changeKinds.rerun_audit_failures.stage(context, owner(scope), change(), payload);
  expect((await stage()).preview.spend).toBe(
    '3 prompt runs for 3 answers, with your own provider keys',
  );
  await db
    .transaction()
    .execute((trx) =>
      changeKinds.rerun_audit_failures.confirm(trx, config, owner(scope), change(), payload),
    );
  expect((await stage()).preview.spend).toBe('Nothing new: these answers are already queued');
});

it('override_claim_verdict shows the claim, the model verdict, the current one and the new one', async () => {
  const { preview } = await staged('override_claim_verdict');
  expect(preview.rows).toEqual([
    { label: 'Claim', value: 'Acme Pro costs $49 per month.' },
    { label: 'Model verdict', value: 'contradicted' },
    { label: 'Now', value: 'contradicted' },
    { label: 'After', value: 'supported' },
    { label: 'Note', value: 'Checked the pricing page' },
  ]);
});

it('rerun_page offers one tracked page by URL and refuses an untracked one with the plain reason', async () => {
  const { preview } = await staged('rerun_page');
  expect({ title: preview.title, rows: preview.rows }).toEqual({
    title: 'Crawl one page again',
    rows: [
      { label: 'Page', value: 'https://example.test/a' },
      { label: 'Pages', value: '1 tracked page' },
      { label: 'Single-page crawls', value: '1 of 50 this period, counting this one' },
    ],
  });
  const { scope } = await table.rerun_page.arrange();
  await expect(
    changeKinds.rerun_page.stage(
      { db, config, workspaceId: scope.workspaceId, projectId: scope.projectId },
      owner(scope),
      { id: randomUUID(), projectId: scope.projectId },
      { url: 'https://example.test/underwear' },
    ),
  ).rejects.toMatchObject({
    code: 'rerun_not_allowed',
    message: 'This page is not in the tracked set, so it cannot be crawled on its own',
  });
});

it('start_crawl says it crawls the whole site, how many pages, and the full crawls used', async () => {
  const { preview } = await staged('start_crawl');
  expect(preview.title).toBe('Crawl the whole site');
  expect(preview.rows.filter((row) => row.label !== 'robots.txt')).toEqual([
    { label: 'Website', value: 'https://example.test/' },
    {
      label: 'Pages',
      value: 'Up to 500 pages: your 1 tracked page, then new ones until the set is full',
    },
    { label: 'Full crawls', value: '1 of 10 this period, counting this one' },
  ]);
});

it('schedule shows when it runs, what it asks and what each run spends', async () => {
  const { scope, payload } = await table.schedule.arrange();
  const { schedule } = z.object({ schedule: z.record(z.string(), z.json()) }).parse(payload);
  const context = { db, config, workspaceId: scope.workspaceId, projectId: scope.projectId };
  const stage = (change: Record<string, unknown>) =>
    changeKinds.schedule.stage(
      context,
      owner(scope),
      { id: randomUUID(), projectId: scope.projectId },
      { schedule: { ...schedule, ...change } },
    );
  const { preview } = await stage({
    cadence: 'every_n_minutes',
    interval_minutes: 180,
    repetitions: 2,
  });
  expect(preview).toEqual({
    title: 'Create an audit schedule',
    rows: [
      { label: 'Type', value: 'Brand prompts' },
      { label: 'Prompt set', value: 'Set' },
      { label: 'Runs', value: 'Every 3 hours' },
      { label: 'Timezone', value: 'UTC' },
      { label: 'Next run', value: 'Right away' },
      { label: 'State', value: 'On' },
      { label: 'Engines', value: 'chatgpt' },
      { label: 'Markets', value: expect.any(String) },
      { label: 'Repetitions', value: '2' },
    ],
    spend: 'Up to 2 prompt runs each run, in at most 6 provider attempts, with today’s prompts',
    opens: null,
  });
  expect((await stage({ enabled: false })).preview.spend).toBe('Nothing while it is paused');
});

it('update_audit_schedule shows each term before and after, and the spend of the schedule it leaves', async () => {
  const { scope, payload } = await table.update_audit_schedule.arrange();
  const context = { db, config, workspaceId: scope.workspaceId, projectId: scope.projectId };
  const { preview } = await changeKinds.update_audit_schedule.stage(
    context,
    owner(scope),
    { id: randomUUID(), projectId: scope.projectId },
    {
      schedule_id: payload.schedule_id,
      changes: { cadence: 'every_n_minutes', interval_minutes: 1440, repetitions: 5 },
    },
  );
  const labels = ['Runs, now', 'Runs, after', 'Repetitions, now', 'Repetitions, after', 'Engines'];
  expect(preview.rows.filter((row) => labels.includes(row.label))).toEqual([
    { label: 'Runs, now', value: 'daily' },
    { label: 'Runs, after', value: 'Every day' },
    { label: 'Engines', value: 'chatgpt' },
    { label: 'Repetitions, now', value: 'Default, 3' },
    { label: 'Repetitions, after', value: '5' },
  ]);
  expect(preview.spend).toBe(
    'Up to 5 prompt runs each run, in at most 15 provider attempts, with today’s prompts',
  );
});

it('update_audit_schedule shows a benchmark mode it clears', async () => {
  const { scope, payload } = await table.update_audit_schedule.arrange();
  await db
    .updateTable('audit_schedules')
    .set({ benchmark_mode: 'forced_grounded' })
    .where('id', '=', z.string().parse(payload.schedule_id))
    .execute();
  const { preview } = await changeKinds.update_audit_schedule.stage(
    { db, config, workspaceId: scope.workspaceId, projectId: scope.projectId },
    owner(scope),
    { id: randomUUID(), projectId: scope.projectId },
    { schedule_id: payload.schedule_id, changes: { benchmark_mode: null } },
  );
  expect(preview.rows.filter((row) => row.label.startsWith('Benchmark mode'))).toEqual([
    { label: 'Benchmark mode, now', value: 'forced grounded' },
    { label: 'Benchmark mode, after', value: 'empty' },
  ]);
});

it('create_keyword_review shows its market and depth, and which defaults it would replace', async () => {
  const { scope, payload } = await table.create_keyword_review.arrange();
  const context = { db, config, workspaceId: scope.workspaceId, projectId: scope.projectId };
  const review = async (more: Record<string, unknown>) =>
    (
      await changeKinds.create_keyword_review.stage(
        context,
        owner(scope),
        { id: randomUUID(), projectId: scope.projectId },
        {
          ...payload,
          ...more,
          datasets: [{ kind: 'keyword_suggestions', seed: 'trail shoes', depth: 40 }],
        },
      )
    ).preview.rows;
  const saved = await review({ save_as_defaults: true });
  expect(saved).toEqual(
    expect.arrayContaining([
      {
        label: 'Dataset',
        value: 'keyword suggestions, for “trail shoes”, up to 40 rows, by volume',
      },
      { label: 'Market', value: 'United States · en' },
      {
        label: 'Saved as defaults',
        value: 'Yes: these become the project’s research defaults',
      },
      {
        label: 'Default list depths, after',
        value: expect.stringContaining('keyword suggestions 40'),
      },
    ]),
  );
  expect((await review({})).filter((row) => row.label.startsWith('Default '))).toEqual([]);
});
