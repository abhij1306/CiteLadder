import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  META_SUGGESTION_BATCH_MAX,
  metaSuggestionRequestResponseSchema,
  metaSuggestionsSchema,
  siteIssuesPageSchema,
} from '@citeladder/contracts/site-health';
import { createApp } from '../src/app.ts';
import { policy } from '../src/config.ts';
import { createModelGateway, gatewaySettings } from '../src/models/gateway.ts';
import { metaSuggestionTask } from '../src/site-health/meta-suggestion-task.ts';
import { metaSuggestions, pageEvidence } from '../src/site-health/meta-suggestions.ts';
import { generateMetaSuggestions } from '../src/site-health/meta-suggestion-execution.ts';
import { interactiveSlots } from '../src/http/interactive-slots.ts';
import { interactiveCapacity } from '../src/config/execution.ts';
import { TEST_SESSION_COOKIE, asOwner, sessionToken, testConfig, testDatabase } from './support.ts';
import { databaseGateway } from './database-gateway.ts';
import { loadWorkerSettings } from '../src/config/analytics.ts';
import { AnalyticsWorker } from '../src/workers/analytics-worker.ts';
import { landFinalRevisions } from './site-health-finalize-fixtures.ts';
import { SiteFixtures, type SiteSeed } from './site-health-fixtures.ts';
import type { Tenant } from './visibility-fixtures.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const config = testConfig();
const db = testDatabase(config);
const app = createApp(config, db);
const fixtures = new SiteFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const TITLE = 'technical.title_present';
const SUGGESTED = 'Trail running shoes for wet ground | Acme Outfitters';

async function request(
  tenant: Tenant,
  path: string,
  init: { method?: string; body?: unknown; key?: string } = {},
) {
  return app.request(`/api/v1${path}`, {
    method: init.method ?? 'GET',
    headers: {
      cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: tenant.userId, ver: 0 })}`,
      'x-workspace-id': tenant.workspaceId,
      'content-type': 'application/json',
      ...(init.key ? { 'Idempotency-Key': init.key } : {}),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

async function untitledPage(seed: SiteSeed, path: string) {
  const page = await fixtures.page(
    seed,
    path,
    { title: '', headings: { h1_texts: ['Trail shoes'] }, body: { text: 'Shoes for wet trails.' } },
    { observed: true },
  );
  const evaluationId = await fixtures.evaluation(seed, page, TITLE, 'missing');
  const rule = policy.site_health.rule_catalog.find((item) => item.rule_id === TITLE)!;
  await db
    .insertInto('site_issues')
    .values({
      id: randomUUID(),
      workspace_id: seed.workspaceId,
      project_id: seed.projectId,
      crawl_id: seed.crawlId,
      site_url_id: page.id,
      analysis_id: page.analysisId,
      evaluation_id: evaluationId,
      source_artifact_id: page.artifactId,
      rule_id: TITLE,
      dimension: rule.dimension,
      category: rule.category,
      severity: rule.severity,
      evidence: JSON.stringify({ title: '' }),
      description: rule.description,
      remediation: rule.remediation,
      analyzer_version: policy.site_health.versions.analyzer,
      rule_version: rule.rule_version,
      created_at: new Date(),
    })
    .execute();
  return page.id;
}

const crawlRow = (seed: SiteSeed) =>
  db
    .selectFrom('site_crawls')
    .selectAll()
    .where('id', '=', seed.crawlId)
    .where('workspace_id', '=', seed.workspaceId)
    .executeTakeFirstOrThrow();

async function siteWith(paths: readonly string[]) {
  const seed = await fixtures.crawl('completed');
  const ids: string[] = [];
  for (const path of paths) ids.push(await untitledPage(seed, path)); // NOSONAR
  await db.transaction().execute(async (trx) => {
    const crawl = await trx
      .selectFrom('site_crawls')
      .selectAll()
      .where('id', '=', seed.crawlId)
      .where('workspace_id', '=', seed.workspaceId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    await landFinalRevisions(trx, crawl);
  });
  const listed = await request(seed, `/site-crawls/${seed.crawlId}/issues`);
  expect(listed.status, await listed.clone().text()).toBe(200);
  const page = siteIssuesPageSchema.parse(await listed.json());
  const groupId = page.items.find((item) => item.rule_id === TITLE)!.group_id;
  return { seed, ids, groupId };
}

function fakeModel(texts: readonly string[], model = 'claude-haiku-5-5') {
  let call = 0;
  const io = {
    fetch: vi.fn<typeof fetch>(async () =>
      Response.json({
        model,
        choices: [{ message: { content: JSON.stringify({ text: texts[call++ % texts.length] }) } }],
        usage: { prompt_tokens: 400, completion_tokens: 30 },
      }),
    ),
    sleep: async () => {},
  };
  const gateway = () =>
    createModelGateway(
      {
        ...gatewaySettings({}),
        apiKey: 'test-only',
        model,
        baseUrl: 'https://model.test',
      },
      io,
    );
  return { io, gateway };
}

async function runTasks(seed: SiteSeed, gateway: ReturnType<typeof fakeModel>['gateway']) {
  const tasks = await db
    .selectFrom('analytics_tasks')
    .selectAll()
    .where('workspace_id', '=', seed.workspaceId)
    .where('task_kind', '=', 'meta_suggestions')
    .orderBy('created_at')
    .execute();
  const run = metaSuggestionTask(gateway);
  for (const task of tasks) await run(task, { db, checkCancelled: async () => {}, maxAttempts: 3 }); // NOSONAR
  return tasks.length;
}

const generate = (seed: SiteSeed, groupId: string, body: unknown, key?: string) =>
  request(seed, `/site-crawls/${seed.crawlId}/issues/${groupId}/meta-suggestions`, {
    method: 'POST',
    body,
    key,
  });

async function suggestions(seed: SiteSeed, groupId: string, ids: readonly string[]) {
  const response = await request(
    seed,
    `/site-crawls/${seed.crawlId}/issues/${groupId}/meta-suggestions?site_url_ids=${ids.join(',')}`,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return metaSuggestionsSchema.parse(await response.json());
}

describe('Bulk title and meta suggestions', () => {
  it('reads the current titles without the text of the pages', async () => {
    const { seed, ids, groupId } = await siteWith(['/a']);
    const text = 'Shoes for wet trails. '.repeat(9000);
    const saved = { title: 'Trail shoes', headings: { h1_texts: ['Shoes'] }, body: { text } };
    await asOwner((owner) =>
      owner
        .updateTable('site_fetch_artifacts')
        .set({ normalized_facts: JSON.stringify(saved) })
        .where('crawl_id', '=', seed.crawlId)
        .execute(),
    );
    let read = 0;
    const measured = db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        read += JSON.stringify(result.rows).length;
        return result;
      },
    });
    const scope = { workspaceId: seed.workspaceId, crawlId: seed.crawlId, groupId };
    const { items } = await metaSuggestions(measured, { ...scope, siteUrlIds: ids });
    expect(items).toEqual([{ site_url_id: ids[0], current: 'Trail shoes', suggestion: null }]);
    expect(read).toBeLessThan(20_000);
    read = 0;
    const crawl = await crawlRow(seed);
    const [evidence] = [...(await pageEvidence(measured, crawl, ids)).values()];
    expect(evidence).toMatchObject({
      title: 'Trail shoes',
      h1: ['Shoes'],
      body_excerpt: text.slice(0, policy.meta_suggestions.body_excerpt_chars),
    });
    expect(read).toBeLessThan(20_000);
  });

  it('saves one suggestion per page and rule, charges it, and reads it without calling the model', async () => {
    const { seed, ids, groupId } = await siteWith(['/a', '/b']);
    const [a, b] = ids as [string, string];
    for (const _ of [1, 2]) {
      const queued = await generate(seed, groupId, { kind: 'pages', site_url_ids: [a] }); // NOSONAR
      expect(queued.status, await queued.clone().text()).toBe(202);
      expect(await queued.json()).toEqual({ rule_id: TITLE, queued_count: 1, remaining_count: 0 });
    }
    const pending = await suggestions(seed, groupId, [a, b]);
    expect(
      pending.items.map((item) => [item.site_url_id, item.suggestion?.status ?? null]),
    ).toEqual([
      [a, 'pending'],
      [b, null],
    ]);
    const model = fakeModel([SUGGESTED]);
    expect(await runTasks(seed, model.gateway)).toBe(2);
    expect(model.io.fetch).toHaveBeenCalledTimes(1);
    const read = await suggestions(seed, groupId, [a, b]);
    expect(read.items).toEqual([
      {
        site_url_id: a,
        current: null,
        suggestion: {
          status: 'ready',
          text: SUGGESTED,
          model: 'claude-haiku-5-5',
          generated_at: expect.any(String),
        },
      },
      { site_url_id: b, current: null, suggestion: null },
    ]);
    expect(model.io.fetch).toHaveBeenCalledTimes(1);
    const rows = await db
      .selectFrom('page_meta_suggestions')
      .select(['site_url_id', 'status', 'source_crawl_id'])
      .where('workspace_id', '=', seed.workspaceId)
      .execute();
    expect(rows).toEqual([{ site_url_id: a, status: 'ready', source_crawl_id: seed.crawlId }]);
  });

  it.each([
    ['the call record', 'insert into "model_calls"'],
    ['the saved text', 'update "page_meta_suggestions"'],
    ['the end of the task', 'update "analytics_tasks" set "status" = $1, "completed_at"'],
  ])('finishes each page when the connection drops at %s', async (_, statement) => {
    const { seed, ids, groupId } = await siteWith(['/a', '/b']);
    expect((await generate(seed, groupId, { kind: 'all' })).status).toBe(202);
    const model = fakeModel([SUGGESTED]);
    const proxy = await databaseGateway();
    const through = testDatabase(testConfig({ DATABASE_URL: proxy.url }));
    const { id } = await db
      .selectFrom('analytics_tasks')
      .select('id')
      .where('workspace_id', '=', seed.workspaceId)
      .where('task_kind', '=', 'meta_suggestions')
      .executeTakeFirstOrThrow();
    const worker = new AnalyticsWorker(through, loadWorkerSettings({}), {
      taskScope: { workspaceId: seed.workspaceId, taskIds: [id] },
      executors: { meta_suggestions: metaSuggestionTask(model.gateway) },
    });
    let dropped = 0;
    for (let run = 0; run < 3; run += 1) {
      if (run < 2) proxy.drop(statement, 1);
      await worker.runOnce(); // NOSONAR
      dropped += proxy.dropped();
      await db // NOSONAR
        .updateTable('analytics_tasks')
        .set({ available_at: new Date(0) })
        .where('id', '=', id)
        .where('status', '=', 'retry_wait')
        .execute();
    }
    await through.destroy();
    await proxy.stop();
    expect(dropped).toBeGreaterThan(0);
    const read = await suggestions(seed, groupId, ids);
    expect(read.items.map((item) => item.suggestion?.status)).toEqual(['ready', 'ready']);
  });

  it('skips a page a newer request took over while the job runs', async () => {
    const { seed, ids, groupId } = await siteWith(['/a', '/b']);
    await generate(seed, groupId, { kind: 'all' });
    const [first] = await db
      .selectFrom('analytics_tasks')
      .selectAll()
      .where('workspace_id', '=', seed.workspaceId)
      .where('task_kind', '=', 'meta_suggestions')
      .execute();
    const later = [...ids].sort()[1]!;
    let takeover: Promise<Response> | undefined;
    const model = fakeModel([SUGGESTED]);
    await metaSuggestionTask(model.gateway)(first!, {
      db,
      maxAttempts: 3,
      checkCancelled: async () => {
        takeover ??= generate(seed, groupId, { kind: 'pages', site_url_ids: [later] });
        await takeover;
      },
    });
    expect(model.io.fetch).toHaveBeenCalledTimes(1);
    const read = await suggestions(seed, groupId, ids);
    expect(read.items.map((item) => [item.site_url_id === later, item.suggestion?.status])).toEqual(
      ids.map((id) => [id === later, id === later ? 'pending' : 'ready']),
    );
  });

  it('queues a page once when two generate-all requests race', async () => {
    const { seed, groupId } = await siteWith(['/a']);
    const answers = await Promise.all([
      generate(seed, groupId, { kind: 'all' }),
      generate(seed, groupId, { kind: 'all' }),
    ]);
    const queued = await Promise.all(
      answers.map(
        async (answer) =>
          metaSuggestionRequestResponseSchema.parse(await answer.json()).queued_count,
      ),
    );
    expect(queued.toSorted()).toEqual([0, 1]);
  });

  it('keeps suggestions inside their workspace', async () => {
    const { seed, ids, groupId } = await siteWith(['/a']);
    const other = await fixtures.crawl('completed');
    const foreignRead = await request(
      other,
      `/site-crawls/${seed.crawlId}/issues/${groupId}/meta-suggestions?site_url_ids=${ids[0]}`,
    );
    const foreignWrite = await generate(other, groupId, { kind: 'all' });
    const own = await generate(seed, groupId, { kind: 'all' });
    expect([foreignRead.status, foreignWrite.status, own.status]).toEqual([404, 404, 202]);
  });

  it('caps one bulk job and leaves the rest for the next request', async () => {
    const paths = Array.from({ length: META_SUGGESTION_BATCH_MAX + 2 }, (_, index) => `/p${index}`);
    const { seed, ids, groupId } = await siteWith(paths);
    const tooMany = await generate(seed, groupId, {
      kind: 'pages',
      site_url_ids: ids.slice(0, META_SUGGESTION_BATCH_MAX + 1),
    });
    expect(tooMany.status).toBe(422);
    const first = await generate(seed, groupId, { kind: 'all' });
    const second = await generate(seed, groupId, { kind: 'all' });
    expect([await first.json(), await second.json()]).toEqual([
      { rule_id: TITLE, queued_count: META_SUGGESTION_BATCH_MAX, remaining_count: 2 },
      { rule_id: TITLE, queued_count: 2, remaining_count: 0 },
    ]);
    const tasks = await db
      .selectFrom('analytics_tasks')
      .select('id')
      .where('workspace_id', '=', seed.workspaceId)
      .where('task_kind', '=', 'meta_suggestions')
      .execute();
    expect(tasks).toHaveLength(2);
  });

  it('exports suggestions for the selected pages with spreadsheet-safe cells', async () => {
    const { seed, ids, groupId } = await siteWith(['/a', '/b']);
    const formula = '=HYPERLINK("https://evil.test","Trail shoes, wet trails")';
    await generate(seed, groupId, { kind: 'all' });
    await runTasks(seed, fakeModel([formula, SUGGESTED]).gateway);
    const unsafe = await db
      .selectFrom('page_meta_suggestions')
      .select('site_url_id')
      .where('workspace_id', '=', seed.workspaceId)
      .where('suggestion', '=', formula)
      .executeTakeFirstOrThrow();
    expect(ids).toContain(unsafe.site_url_id);
    const response = await request(
      seed,
      `/site-crawls/${seed.crawlId}/export.csv?view=issue&group_id=${groupId}&site_url_ids=${unsafe.site_url_id}`,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const lines = (await response.text()).trim().split('\r\n');
    expect(lines[0]?.split(',').slice(0, 5)).toEqual([
      'normalized_url',
      'page_kind',
      'value',
      'value_length',
      'suggested_title',
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"\'=HYPERLINK(""https://evil.test"",""Trail shoes, wet trails"")"');
  });

  it('drafts at most draft_concurrency pages of one batch at the same time', async () => {
    const cap = policy.meta_suggestions.draft_concurrency;
    const paths = Array.from({ length: cap + 1 }, (_, index) => `/p${index}`);
    const { seed, ids, groupId } = await siteWith(paths);
    await generate(seed, groupId, { kind: 'all' });
    let inFlight = 0;
    let peak = 0;
    const { promise: full, resolve: open } = Promise.withResolvers<void>();
    const model = fakeModel([SUGGESTED]);
    const send = model.io.fetch.getMockImplementation()!;
    model.io.fetch.mockImplementation(async (...args) => {
      peak = Math.max(peak, ++inFlight);
      if (inFlight === cap) open();
      await full;
      inFlight--;
      return send(...args);
    });
    await runTasks(seed, model.gateway);
    expect(peak).toBe(cap);
    const read = await suggestions(seed, groupId, ids);
    expect(read.items.map((item) => item.suggestion?.status)).toEqual(ids.map(() => 'ready'));
  });

  it.each(['pages', 'all'] as const)(
    'queues one batch of %s when a lost request is sent again with its key',
    async (kind) => {
      const { seed, ids, groupId } = await siteWith(['/a', '/b']);
      const body = kind === 'pages' ? { kind, site_url_ids: ids } : { kind };
      const key = randomUUID();
      const answers = await Promise.all([
        generate(seed, groupId, body, key),
        generate(seed, groupId, body, key),
      ]);
      answers.push(await generate(seed, groupId, body, key));
      for (const answer of answers)
        expect(await answer.json()).toEqual({
          rule_id: TITLE,
          queued_count: 2,
          remaining_count: 0,
        }); // NOSONAR
      const tasks = await db
        .selectFrom('analytics_tasks')
        .select('id')
        .where('workspace_id', '=', seed.workspaceId)
        .where('task_kind', '=', 'meta_suggestions')
        .execute();
      expect(tasks).toHaveLength(1);
    },
  );

  it('drafts in the request while a slot is free and leaves the job queued when none is', async () => {
    const { seed, ids, groupId } = await siteWith(['/a', '/b']);
    const [a, b] = ids as [string, string];
    const model = fakeModel([SUGGESTED]);
    const ask = (siteUrlId: string) =>
      generateMetaSuggestions(db, {
        workspaceId: seed.workspaceId,
        crawlId: seed.crawlId,
        groupId,
        userId: seed.userId,
        request: { kind: 'pages', site_url_ids: [siteUrlId] },
        config,
        signal: new AbortController().signal,
        gateway: model.gateway,
      });
    expect(await ask(a)).toEqual({ rule_id: TITLE, queued_count: 1, remaining_count: 0 });
    const held = Array.from({ length: interactiveCapacity.slots }, () =>
      interactiveSlots.acquire({ workspaceId: randomUUID(), userId: randomUUID() }),
    );
    try {
      await ask(b);
    } finally {
      for (const slot of held) slot.release();
    }
    const read = await suggestions(seed, groupId, [a, b]);
    expect(read.items.map((item) => [item.site_url_id, item.suggestion?.status])).toEqual([
      [a, 'ready'],
      [b, 'pending'],
    ]);
    const tasks = await db
      .selectFrom('analytics_tasks')
      .select('status')
      .where('workspace_id', '=', seed.workspaceId)
      .where('task_kind', '=', 'meta_suggestions')
      .orderBy('created_at')
      .execute();
    expect(tasks.map((task) => task.status)).toEqual(['succeeded', 'queued']);
  });

  it('leaves the rows pending and the task for the runner when the request aborts mid-batch', async () => {
    const { seed, ids, groupId } = await siteWith(['/a', '/b']);
    const aborted = new AbortController();
    const model = fakeModel([SUGGESTED]);
    const send = model.io.fetch.getMockImplementation()!;
    model.io.fetch.mockImplementation(async (...args) => {
      aborted.abort();
      return send(...args);
    });
    await generateMetaSuggestions(db, {
      workspaceId: seed.workspaceId,
      crawlId: seed.crawlId,
      groupId,
      userId: seed.userId,
      request: { kind: 'all' },
      config,
      signal: aborted.signal,
      gateway: model.gateway,
    });
    const read = await suggestions(seed, groupId, ids);
    expect(read.items.map((item) => item.suggestion?.status)).toEqual(['pending', 'pending']);
    const [task] = await db
      .selectFrom('analytics_tasks')
      .select(['status', 'lease_owner'])
      .where('workspace_id', '=', seed.workspaceId)
      .where('task_kind', '=', 'meta_suggestions')
      .execute();
    expect(task).toEqual({ status: 'retry_wait', lease_owner: null });
  });
});
