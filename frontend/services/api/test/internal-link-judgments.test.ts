import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';

import { policy } from '../src/config.ts';
import { record } from '../src/db/json.ts';
import { setLogSink } from '../src/logging.ts';
import {
  internalLinkJudge,
  compensateInternalLinks,
} from '../src/site-health/internal-link-judgments.ts';
import { compensateTerminalTasks } from '../src/workers/terminal-compensation.ts';
import { ModelError } from '../src/models/http.ts';
import { enqueueTask } from '../src/queue/enqueue.ts';
import { admitLinkRun, linkRun } from '../src/site-health/internal-link-runs.ts';
import { seedProject } from './referral-fixtures.ts';
import { SiteFixtures } from './site-health-fixtures.ts';
import { databaseFault, Fixtures, testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new Fixtures(db);
const siteFixtures = new SiteFixtures(db);
let actor: string;
let workspace: string;
let project: string;
let crawl: string;
beforeAll(async () => {
  actor = await fixtures.user();
  workspace = await fixtures.ownedWorkspace(actor);
  project = await seedProject(db, workspace);
  const profile = randomUUID();
  const now = new Date();
  await db
    .insertInto('site_health_profiles')
    .values({
      id: profile,
      workspace_id: workspace,
      project_id: project,
      root_host: 'example.test',
      root_url: 'https://example.test/',
      registrable_domain: 'example.test',
      selection_version: 0,
      created_at: now,
      updated_at: now,
    })
    .execute();
  crawl = randomUUID();
  await db
    .insertInto('site_crawls')
    .values({
      id: crawl,
      workspace_id: workspace,
      project_id: project,
      profile_id: profile,
      root_url: 'https://example.test/',
      random_seed: 'test',
      status: 'completed',
      discovery_status: 'completed',
      analysis_status: 'completed',
      sample_mode: false,
      inventory_complete: true,
      admitted_url_count: 0,
      analyzed_url_count: 0,
      discovered_url_count: 0,
      failed_url_count: 0,
      discovery_requested_count: 0,
      analysis_requested_count: 0,
      partial_reason: '',
      error_message: '',
      extractor_version: '1',
      analyzer_version: '1',
      scoring_version: '1',
      rule_catalog_version: '1',
      created_at: now,
      updated_at: now,
      completed_at: now,
    })
    .execute();
});
afterAll(async () => {
  await siteFixtures.cleanup();
  await fixtures.cleanup();
  await db.destroy();
});

async function seed(sources = 2) {
  const requests = Array.from({ length: sources }, (_item, index) => ({
    id: randomUUID(),
    candidates: [{ id: randomUUID(), key: 't0' }],
    request: {
      state: { source: index },
      questions: { link_t0: { type: 'noul' }, anchor_t0: { type: 'choice' } },
    },
  }));
  const id = randomUUID();
  await db
    .insertInto('site_internal_link_runs')
    .values({
      id,
      workspace_id: workspace,
      project_id: project,
      crawl_id: crawl,
      actor_id: actor,
      idempotency_key: id,
      state: 'queued',
      policy_version: 1,
      created_at: new Date(),
      manifest: JSON.stringify({ requests, candidates: requests.flatMap((r) => r.candidates) }),
    })
    .execute();
  const taskId = await enqueueTask(db, {
    workspaceId: workspace,
    projectId: project,
    kind: 'internal_link_judgment',
    payload: { run_id: id },
    keyParts: [id],
    maxAttempts: 2,
  });
  const task = await db
    .updateTable('analytics_tasks')
    .set({
      status: 'running',
      lease_owner: 'test',
      lease_expires_at: new Date(Date.now() + 60_000),
    })
    .where('id', '=', taskId!)
    .returningAll()
    .executeTakeFirstOrThrow();
  return { id, task, requests };
}
async function events(id: string, kind: string) {
  return db
    .selectFrom('site_internal_link_events')
    .selectAll()
    .where('run_id', '=', id)
    .where('kind', '=', kind)
    .execute();
}
const context = { db, maxAttempts: 2, checkCancelled: async () => {} };

describe('internal link judgment execution', () => {
  it('commits every dispatch before concurrent sends and maps answers to frozen candidates', async () => {
    const { id, task, requests } = await seed(3);
    let started = 0;
    let release!: () => void;
    const allStarted = new Promise<void>((resolve) => {
      release = resolve;
    });
    const decide = vi.fn(async (state: unknown) => {
      expect(await events(id, 'dispatch')).toHaveLength(3);
      if (++started === 3) release();
      await allStarted;
      return {
        model: 'fixture',
        usage: { input_tokens: 1 },
        answers: {
          link_t0: { type: 'noul', noul: Number(record(state).source) / 10 },
          anchor_t0: { type: 'choice', choice: 'a0' },
        },
      };
    });
    const execute = internalLinkJudge(() => ({ model: 'fixture', decide }));
    await execute(task, context);
    await execute(task, context);
    expect(decide).toHaveBeenCalledTimes(3);
    const outcomes = await events(id, 'outcome');
    expect(
      new Map(outcomes.map((e) => [e.candidate_id, record(record(e.evidence).answers).link])),
    ).toEqual(
      new Map(
        requests.map((r, index) => [r.candidates[0]!.id, { type: 'noul', noul: index / 10 }]),
      ),
    );
    expect(
      await db
        .selectFrom('analytics_tasks')
        .select('id')
        .where('task_kind', '=', 'internal_link_publish')
        .where('payload', '@>', JSON.stringify({ run_id: id }))
        .execute(),
    ).toHaveLength(1);
  });

  it('sends a few requests at a time until every one is answered', async () => {
    const { id, task } = await seed(5);
    let open = 0;
    let most = 0;
    const decide = vi.fn(async () => {
      most = Math.max(most, (open += 1));
      const last = decide.mock.calls.length === 5;
      if (!last) await vi.waitFor(() => expect(most).toBeGreaterThanOrEqual(2));
      await new Promise(setImmediate);
      open -= 1;
      return { model: 'fixture', answers: {} };
    });
    const settings = { ...policy.internal_links, judge_concurrency: 2 };
    await internalLinkJudge(() => ({ model: 'fixture', decide }), settings)(task, context);
    expect(await events(id, 'outcome')).toHaveLength(5);
    expect(decide).toHaveBeenCalledTimes(5);
    expect(most).toBe(2);
  });

  it('leaves what it has no time for to a further task, unsent and unmarked', async () => {
    const { id, task } = await seed(5);
    const decide = vi.fn(async () => ({ model: 'fixture', answers: {} }));
    const client = () => ({ model: 'fixture', decide });
    const settings = {
      ...policy.internal_links,
      judge_concurrency: 2,
      job_deadline_seconds: 30,
      judge_finish_seconds: 30,
    };
    const marked = async () => [
      decide.mock.calls.length,
      (await events(id, 'dispatch')).length,
      (await events(id, 'outcome')).length,
    ];
    await internalLinkJudge(client, settings)(task, context);
    expect(await marked()).toEqual([2, 2, 2]);
    const next = await db
      .updateTable('analytics_tasks')
      .set({ status: 'running', lease_owner: 'test', lease_expires_at: task.lease_expires_at })
      .where('task_kind', '=', 'internal_link_judgment')
      .where('status', '=', 'queued')
      .where('payload', '@>', JSON.stringify({ run_id: id }))
      .returningAll()
      .executeTakeFirstOrThrow();
    await internalLinkJudge(client, { ...settings, judge_finish_seconds: 0 })(next, context);
    expect(await marked()).toEqual([5, 5, 5]);
    expect((await events(id, 'outcome')).map((e) => record(e.evidence).state)).toEqual(
      Array(5).fill('completed'),
    );
  });

  it('closes deadline-limited sends without replaying them', async () => {
    const { id, task } = await seed(1);
    const decide = vi.fn(
      async (_state: unknown, _questions: Record<string, unknown>, signal?: AbortSignal) => {
        await new Promise<void>((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
        });
        return { model: 'fixture', answers: {} };
      },
    );
    const execute = internalLinkJudge(() => ({ model: 'fixture', decide }), {
      ...policy.internal_links,
      job_deadline_seconds: 0.02,
    });
    await execute(task, context);
    await execute(task, context);
    expect(decide).toHaveBeenCalledTimes(1);
    expect((await events(id, 'outcome')).map((e) => e.evidence)).toEqual([
      { state: 'uncertain', reason: 'deadline_exceeded' },
    ]);
  });

  it('leaves what a spend pause kept back unsent, and judges it when the day opens', async () => {
    const { id, task } = await seed(3);
    const rates = policy.costs.platform;
    const configured = { ...rates };
    const decide = vi.fn(async () => {
      if (decide.mock.calls.length === 2) rates.daily_uncharged_workspace_share_microusd = 0;
      return { model: 'fixture', answers: {} };
    });
    const execute = internalLinkJudge(() => ({ model: 'fixture', decide }), {
      ...policy.internal_links,
      judge_concurrency: 1,
    });
    try {
      await expect(execute(task, context)).rejects.toMatchObject({ code: 'platform_spend_paused' });
      expect(await events(id, 'dispatch')).toHaveLength(2);
      expect(await events(id, 'outcome')).toHaveLength(2);
    } finally {
      Object.assign(rates, configured);
    }
    await execute(task, context);
    expect(decide).toHaveBeenCalledTimes(3);
    expect((await events(id, 'outcome')).map((e) => record(e.evidence).state)).toEqual([
      'completed',
      'completed',
      'completed',
    ]);
  });

  it('settles provider faults as uncertain and fails the task on any other fault', async () => {
    const provider = await seed(1);
    const unavailable = vi.fn(async () => {
      throw new ModelError('connection');
    });
    const records: Record<string, unknown>[] = [];
    const restore = setLogSink((line) => records.push(JSON.parse(line) as Record<string, unknown>));
    try {
      await internalLinkJudge(() => ({ model: 'fixture', decide: unavailable }))(
        provider.task,
        context,
      );
    } finally {
      setLogSink(restore);
    }
    expect((await events(provider.id, 'outcome')).map((e) => e.evidence)).toEqual([
      { state: 'uncertain', reason: 'connection' },
    ]);
    expect(records.filter((entry) => entry.event === 'internal_link_judgment_uncertain')).toEqual([
      expect.objectContaining({
        reason: 'connection',
        error_class: 'ModelError',
        error_code: 'connection',
        elapsed_ms: expect.any(Number),
      }),
    ]);
    const broken = await seed(1);
    const defect = vi.fn(async () => {
      throw new TypeError('defect');
    });
    await expect(
      internalLinkJudge(() => ({ model: 'fixture', decide: defect }))(broken.task, context),
    ).rejects.toThrow('defect');
    expect(await events(broken.id, 'outcome')).toHaveLength(0);
  });

  it('fences stale leases and cancelled runs, and denies viewers before sending', async () => {
    const { id, task } = await seed(1);
    const decide = vi.fn(async () => ({ model: 'fixture', answers: {} }));
    const execute = internalLinkJudge(() => ({ model: 'fixture', decide }));
    await execute({ ...task, lease_owner: 'stale' }, context);
    await db
      .updateTable('site_internal_link_runs')
      .set({ state: 'cancelled' })
      .where('id', '=', id)
      .execute();
    await execute(task, context);
    expect(decide).not.toHaveBeenCalled();
    expect(await events(id, 'dispatch')).toHaveLength(0);
    const viewer = await fixtures.user();
    await fixtures.member(workspace, viewer, 'viewer');
    const denied = await seed(1);
    await db
      .updateTable('site_internal_link_runs')
      .set({ actor_id: viewer })
      .where('id', '=', denied.id)
      .execute();
    await execute(denied.task, context);
    expect((await events(denied.id, 'outcome')).map((e) => e.evidence)).toEqual([
      { state: 'unavailable', reason: 'permission_unavailable' },
    ]);
  });

  it('abandons a permanently failing terminal compensation after the failure bound', async () => {
    const { id, task } = await seed(1);
    await db
      .updateTable('site_internal_link_runs')
      .set({ manifest: JSON.stringify({ candidates: [{ id: 'not-a-uuid' }] }) })
      .where('id', '=', id)
      .execute();
    await db
      .updateTable('analytics_tasks')
      .set({ status: 'failed', lease_owner: null, lease_expires_at: null })
      .where('id', '=', task.id)
      .execute();
    const payload = async () =>
      record(
        (
          await db
            .selectFrom('analytics_tasks')
            .select('payload')
            .where('id', '=', task.id)
            .executeTakeFirstOrThrow()
        ).payload,
      );
    const limit = policy.analytics.terminal_compensation_max_failures;
    const down = db.withPlugin({
      transformQuery: ({ node }) => {
        if (JSON.stringify(node).includes('site_internal_link')) throw databaseFault('57P01');
        return node;
      },
      transformResult: ({ result }) => Promise.resolve(result),
    });
    await db
      .updateTable('analytics_tasks')
      .set({ completed_at: new Date() })
      .where('id', '=', task.id)
      .execute();
    const retryAt = async () => String((await payload()).terminal_compensation_retry_at);
    await compensateTerminalTasks(down);
    const wait = await retryAt();
    expect(Date.parse(wait)).toBeGreaterThan(Date.now() + 20_000);
    await compensateTerminalTasks(down);
    expect(await retryAt()).toBe(wait);
    expect(await payload()).toMatchObject({ terminal_compensation_failures: 0 });
    await db
      .updateTable('analytics_tasks')
      .set({ payload: sql`payload - 'terminal_compensation_retry_at'` })
      .where('id', '=', task.id)
      .execute();
    for (let attempt = 1; attempt < limit; attempt += 1) await compensateTerminalTasks(db);
    expect(await payload()).toMatchObject({ terminal_compensation_failures: limit - 1 });
    expect((await payload()).terminal_compensated_at).toBeUndefined();
    await compensateTerminalTasks(db);
    await compensateTerminalTasks(db);
    expect(await payload()).toMatchObject({ terminal_compensation_failures: limit });
    expect((await payload()).terminal_compensated_at).toEqual(expect.any(String));
  });

  it('ends a run whose publication failed terminally, so a new run is admitted', async () => {
    const seed = await siteFixtures.crawl();
    const scope = { workspaceId: seed.workspaceId, projectId: seed.projectId };
    const runId = randomUUID();
    await db
      .insertInto('site_internal_link_runs')
      .values({
        id: runId,
        workspace_id: seed.workspaceId,
        project_id: seed.projectId,
        crawl_id: seed.crawlId,
        actor_id: seed.userId,
        idempotency_key: runId,
        state: 'running',
        policy_version: 1,
        created_at: new Date(),
        manifest: JSON.stringify({ candidates: [], page_count: 2, omitted_pages: 0 }),
      })
      .execute();
    const taskId = await enqueueTask(db, {
      ...scope,
      kind: 'internal_link_publish',
      payload: { run_id: runId },
      keyParts: [runId, 'publish'],
      maxAttempts: 1,
    });
    await db
      .updateTable('analytics_tasks')
      .set({ status: 'failed', error_code: 'task_failed', completed_at: new Date() })
      .where('id', '=', taskId!)
      .execute();
    const admit = () =>
      admitLinkRun(db, scope, seed.userId, {
        crawl_id: seed.crawlId,
        idempotency_key: randomUUID(),
      });
    await expect(admit()).rejects.toThrow('An internal link analysis is already running');
    await compensateTerminalTasks(db, { workspaceId: seed.workspaceId, taskIds: [taskId!] });
    expect((await linkRun(db, scope, runId)).analysis).toMatchObject({
      state: 'failed',
      failure_reason: 'publication_failed',
    });
    const rerun = await siteFixtures.sibling(seed, {
      configuration: JSON.stringify({ page_rerun: true }),
    });
    const failed = await siteFixtures.sibling(seed, { status: 'failed' });
    for (const crawlId of [rerun, failed])
      await expect(
        admitLinkRun(db, scope, seed.userId, { crawl_id: crawlId, idempotency_key: randomUUID() }),
      ).rejects.toThrow('Completed crawl not found');
    expect((await admit()).analysis?.state).toBe('queued');
  });

  it('terminal recovery settles unfinished pairs idempotently after lease sweep', async () => {
    const { id, task, requests } = await seed(2);
    await db
      .insertInto('site_internal_link_events')
      .values({
        id: randomUUID(),
        workspace_id: workspace,
        project_id: project,
        run_id: id,
        candidate_id: requests[0]!.candidates[0]!.id,
        kind: 'dispatch',
        evidence: {},
        created_at: new Date(),
      })
      .execute();
    await db
      .updateTable('analytics_tasks')
      .set({ status: 'failed', lease_owner: null, lease_expires_at: null })
      .where('id', '=', task.id)
      .execute();
    await compensateInternalLinks(db, task);
    await compensateTerminalTasks(db);
    await compensateTerminalTasks(db);
    expect((await events(id, 'outcome')).map((e) => record(e.evidence).state).sort()).toEqual([
      'unavailable',
      'uncertain',
    ]);
  });
});
