import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { policy } from '../src/config.ts';
import { loadWorkerSettings } from '../src/config/analytics.ts';
import { ApiError } from '../src/errors.ts';
import { setLogSink } from '../src/logging.ts';
import { TaskQueue, type QueueTask } from '../src/queue/task-queue.ts';
import { AnalyticsWorker, EXECUTORS, retryDelayMs } from '../src/workers/analytics-worker.ts';
import { enqueueTask } from '../src/queue/enqueue.ts';
import type { Executor } from '../src/queue/executor.ts';
import { ANALYTICS_KIND_NAMES } from '../src/workers/analytics-kinds.ts';
import {
  enqueue,
  REFERRER_DAILY,
  seedImport,
  seedMetricRow,
  seedProject,
  SOURCE_MEDIUM_DAILY,
} from './referral-fixtures.ts';
import { Fixtures, testDatabase } from './support.ts';
import { drainWorkspace } from './analytics-drain.ts';

const db = testDatabase();
const fixtures = new Fixtures(db);
const settings = loadWorkerSettings({});
let workspaceId: string;
let otherWorkspaceId: string;
let projectId: string;

const WINDOW: [string, string] = ['2026-07-20', '2026-07-22'];

let owner: string;
const created: string[] = [];

beforeAll(async () => {
  owner = await fixtures.user();
});

beforeEach(async () => {
  if (created.length > 0) {
    await db.deleteFrom('analytics_tasks').where('workspace_id', 'in', created).execute();
  }
  workspaceId = await fixtures.joinedWorkspace(owner);
  otherWorkspaceId = await fixtures.joinedWorkspace(owner);
  created.push(workspaceId, otherWorkspaceId);
  projectId = await seedProject(db, workspaceId);
});

afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const tasks = (kind: string) =>
  db
    .selectFrom('analytics_tasks')
    .selectAll()
    .where('task_kind', '=', kind)
    .where('project_id', '=', projectId)
    .execute();

const worker = (executors?: Record<string, Executor>) =>
  new AnalyticsWorker(db, settings, { owner: 'worker-test', executors });
const scoped = (
  taskIds: string[],
  executors?: Record<string, Executor>,
  workerSettings: typeof settings = settings,
) =>
  new AnalyticsWorker(db, workerSettings, {
    owner: 'worker-test',
    executors,
    taskScope: { workspaceId, taskIds },
  });
const drain = () => drainWorkspace(db, workspaceId, { owner: 'worker-test' });

it('reports a retry as the runner lane next due time, so the drain waits for it', async () => {
  const id = await enqueue(db, {
    workspaceId,
    projectId,
    kind: 'opportunity_refresh',
    payload: {},
  });
  const soon = new Date(Date.now() + 5000);
  await db
    .updateTable('analytics_tasks')
    .set({ status: 'retry_wait', available_at: soon })
    .where('id', '=', id)
    .execute();
  const due = await worker().nextDue();
  expect(due!.getTime()).toBeLessThanOrEqual(soon.getTime());
});

it('stops at the next I/O boundary after sustained heartbeat errors', async () => {
  const id = await enqueue(db, {
    workspaceId,
    projectId,
    kind: 'commerce_catalog_projection',
    payload: {},
  });
  const beat = vi
    .spyOn(TaskQueue.prototype, 'heartbeat')
    .mockRejectedValue(new Error('renewal unavailable'));
  let stopped = false;
  const execute: Executor = async (_task, ctx) => {
    try {
      while (true) {
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
        await ctx.checkCancelled('provider');
      }
    } finally {
      stopped = true;
    }
  };
  try {
    await scoped(
      [id],
      { commerce_catalog_projection: execute },
      { ...settings, heartbeatIntervalSeconds: 1 },
    ).runOnce();
    expect(beat).toHaveBeenCalledTimes(2);
    expect(stopped).toBe(true);
    expect(
      (await tasks('commerce_catalog_projection')).find((task) => task.id === id)?.status,
    ).toBe('retry_wait');
  } finally {
    beat.mockRestore();
  }
});

it('leaves a failed running transition leased without dispatching or consuming an executor attempt', async () => {
  const id = await enqueue(db, {
    workspaceId,
    projectId,
    kind: 'commerce_catalog_projection',
    payload: {},
  });
  const run = vi.fn();
  const transition = vi
    .spyOn(TaskQueue.prototype, 'markRunning')
    .mockRejectedValueOnce(new Error('Database transition failed'));
  try {
    await scoped([id], { commerce_catalog_projection: run }).runOnce();
    expect(run).not.toHaveBeenCalled();
    expect(
      await db
        .selectFrom('analytics_tasks')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ status: 'leased', attempt_count: 0, lease_owner: 'worker-test' });
  } finally {
    transition.mockRestore();
  }
});

describe('referral chain', () => {
  it('ingests, classifies and projects one import end to end', async () => {
    const seed = await seedImport(db, {
      workspaceId,
      projectId,
      dataset: SOURCE_MEDIUM_DAILY,
      window: WINDOW,
    });
    await seedMetricRow(db, seed, {
      date: '2026-07-20',
      values: ['chatgpt.com', 'referral', '20260720'],
      sessions: 5,
    });
    await seedMetricRow(db, seed, {
      date: '2026-07-21',
      values: ['google', 'organic', '20260721'],
      sessions: 3,
    });
    await enqueue(db, {
      workspaceId,
      projectId,
      kind: 'ingest_referrals',
      payload: { import_artifact_id: seed.artifactId },
    });

    expect(await drain()).toBe(3);

    const classifications = await db
      .selectFrom('referral_classifications')
      .innerJoin(
        'referral_events',
        'referral_events.id',
        'referral_classifications.referral_event_id',
      )
      .select(['referral_events.utm_source', 'ai_source', 'is_ai_referral', 'rule_version'])
      .where('referral_classifications.project_id', '=', projectId)
      .orderBy('referral_events.utm_source')
      .execute();
    expect(classifications).toEqual([
      {
        utm_source: 'chatgpt.com',
        ai_source: 'chatgpt',
        is_ai_referral: true,
        rule_version: policy.referrals.rule_version,
      },
      {
        utm_source: 'google',
        ai_source: 'other',
        is_ai_referral: false,
        rule_version: policy.referrals.rule_version,
      },
    ]);
    const [refresh] = await tasks('ai_referrals_snapshot_refresh');
    expect(refresh?.status).toBe('succeeded');
    expect(refresh?.payload).toMatchObject({ source_revision: seed.syncRunId });

    const snapshot = await db
      .selectFrom('ai_referrals_snapshots')
      .select(['metrics', 'preset_window_days'])
      .where('project_id', '=', projectId)
      .where('granularity', '=', 'day')
      .where('preset_window_days', 'is', null)
      .executeTakeFirstOrThrow();
    expect(snapshot.metrics).toMatchObject({
      referral_volume: [
        { date: '2026-07-20', value: 5 },
        { date: '2026-07-21', value: 0 },
        { date: '2026-07-22', value: 0 },
      ],
      referral_share: [
        { date: '2026-07-20', value: 1 },
        { date: '2026-07-21', value: 0 },
        { date: '2026-07-22', value: null },
      ],
      sources: [{ ai_source: 'chatgpt', sessions: 5, share: 0.625 }],
    });
    const presets = await db
      .selectFrom('ai_referrals_snapshots')
      .select(['preset_window_days', 'granularity'])
      .where('project_id', '=', projectId)
      .where('preset_window_days', 'is not', null)
      .orderBy('preset_window_days')
      .orderBy('granularity')
      .execute();
    expect(presets.map((row) => `${row.preset_window_days}:${row.granularity}`)).toEqual(
      policy.analytics.snapshot_window_days.flatMap((days) =>
        ['day', 'month', 'week'].map((granularity) => `${days}:${granularity}`),
      ),
    );
  });

  it('re-fires the chain for a re-sync and folds only the latest revision', async () => {
    const first = await seedImport(db, {
      workspaceId,
      projectId,
      dataset: SOURCE_MEDIUM_DAILY,
      window: WINDOW,
    });
    await seedMetricRow(db, first, {
      date: '2026-07-20',
      values: ['claude.ai', 'referral', '20260720'],
      sessions: 2,
    });
    await enqueue(db, {
      workspaceId,
      projectId,
      kind: 'ingest_referrals',
      payload: { import_artifact_id: first.artifactId },
    });
    expect(await drain()).toBe(3);

    const second = await seedImport(db, {
      workspaceId,
      projectId,
      dataset: SOURCE_MEDIUM_DAILY,
      window: WINDOW,
      resyncSeq: 1,
      previous: first,
    });
    await seedMetricRow(db, second, {
      date: '2026-07-20',
      values: ['claude.ai', 'referral', '20260720'],
      sessions: 9,
      resyncSeq: 1,
    });
    await enqueue(db, {
      workspaceId,
      projectId,
      kind: 'ingest_referrals',
      payload: { import_artifact_id: second.artifactId },
    });
    expect(await drain()).toBe(3);

    expect((await tasks('ai_referrals_snapshot_refresh')).map((row) => row.status)).toEqual([
      'succeeded',
      'succeeded',
    ]);
    const snapshot = await db
      .selectFrom('ai_referrals_snapshots')
      .select('metrics')
      .where('project_id', '=', projectId)
      .where('granularity', '=', 'day')
      .where('preset_window_days', 'is', null)
      .executeTakeFirstOrThrow();
    expect((snapshot.metrics as { sources: unknown }).sources).toEqual([
      { ai_source: 'claude', sessions: 9, share: 1 },
    ]);
  });

  it('dedupes a re-run of the same artifact into no new events', async () => {
    const seed = await seedImport(db, {
      workspaceId,
      projectId,
      dataset: REFERRER_DAILY,
      window: WINDOW,
    });
    await seedMetricRow(db, seed, {
      date: '2026-07-20',
      values: ['https://chatgpt.com/c/1?secret=x', '20260720'],
      sessions: 1,
    });
    for (let run = 0; run < 2; run += 1) {
      await enqueue(db, {
        workspaceId,
        projectId,
        kind: 'ingest_referrals',
        payload: { import_artifact_id: seed.artifactId },
      });
      await drain();
    }
    const events = await db
      .selectFrom('referral_events')
      .select(['referrer_url', 'referrer_host'])
      .where('import_id', '=', seed.artifactId)
      .execute();
    expect(events).toEqual([
      { referrer_url: 'https://chatgpt.com/c/1', referrer_host: 'chatgpt.com' },
    ]);
  });

  it('never ingests another workspace’s artifact', async () => {
    const foreignProject = await seedProject(db, otherWorkspaceId);
    const foreign = await seedImport(db, {
      workspaceId: otherWorkspaceId,
      projectId: foreignProject,
      dataset: REFERRER_DAILY,
      window: WINDOW,
    });
    await seedMetricRow(db, foreign, {
      date: '2026-07-20',
      values: ['https://claude.ai/', '20260720'],
      sessions: 1,
    });
    await enqueue(db, {
      workspaceId,
      projectId,
      kind: 'ingest_referrals',
      payload: { import_artifact_id: foreign.artifactId },
    });

    await drain();

    const [task] = await tasks('ingest_referrals');
    expect(task).toMatchObject({
      status: 'failed',
      error_code: 'import_artifact_missing',
      attempt_count: 1,
    });
    const events = await db
      .selectFrom('referral_events')
      .select('id')
      .where('import_id', '=', foreign.artifactId)
      .execute();
    expect(events).toEqual([]);
  });
});

describe('referral retention sweep', () => {
  it('deletes only this workspace’s referrals past the horizon', async () => {
    const old = new Date(Date.now() - (policy.referrals.retention_days + 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const recent = new Date().toISOString().slice(0, 10);
    const seed = await seedImport(db, {
      workspaceId,
      projectId,
      dataset: REFERRER_DAILY,
      window: [old, recent],
    });
    await seedMetricRow(db, seed, {
      date: old,
      values: ['https://chatgpt.com/', old.replaceAll('-', '')],
      sessions: 1,
    });
    await seedMetricRow(db, seed, {
      date: recent,
      values: ['https://claude.ai/', recent.replaceAll('-', '')],
      sessions: 1,
    });
    await enqueue(db, {
      workspaceId,
      projectId,
      kind: 'ingest_referrals',
      payload: { import_artifact_id: seed.artifactId },
    });
    await drain();

    await enqueue(db, {
      workspaceId,
      projectId: null,
      kind: 'referral_retention_sweep',
      payload: { sweep_key: recent },
    });
    expect(await drain()).toBe(1);

    const kept = await db
      .selectFrom('referral_events')
      .leftJoin(
        'referral_classifications',
        'referral_classifications.referral_event_id',
        'referral_events.id',
      )
      .select(['referral_events.referrer_host', 'referral_classifications.ai_source'])
      .where('referral_events.import_id', '=', seed.artifactId)
      .execute();
    expect(kept).toEqual([{ referrer_host: 'claude.ai', ai_source: 'claude' }]);
  });
});

describe('finalize', () => {
  it('commits acquired evidence with success and rolls it back when publication fails', async () => {
    const project = await db
      .selectFrom('projects')
      .select('brand_name')
      .where('id', '=', projectId)
      .executeTakeFirstOrThrow();
    const failingPublication: Executor = async () => ({
      error: null,
      persist: async (trx) => {
        await trx
          .updateTable('projects')
          .set({ brand_name: 'Uncommitted evidence' })
          .where('id', '=', projectId)
          .execute();
        throw new Error('Publication failed');
      },
    });
    expect(await runOne({ ingest_referrals: failingPublication })).toMatchObject({
      status: 'retry_wait',
      attempt_count: 1,
    });
    expect(
      await db
        .selectFrom('projects')
        .select('brand_name')
        .where('id', '=', projectId)
        .executeTakeFirstOrThrow(),
    ).toEqual(project);
    expect(
      await runOne({
        ingest_referrals: async () => ({
          error: null,
          persist: async (trx) => {
            await trx
              .updateTable('projects')
              .set({ brand_name: 'Committed evidence' })
              .where('id', '=', projectId)
              .execute();
          },
        }),
      }),
    ).toMatchObject({ status: 'succeeded', attempt_count: 1 });
    expect(
      await db
        .selectFrom('projects')
        .select('brand_name')
        .where('id', '=', projectId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ brand_name: 'Committed evidence' });
  });
  const failing: Executor = async () => {
    throw new Error('projection failed');
  };

  const read = (id: string) =>
    db.selectFrom('analytics_tasks').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  async function runOne(executors: Record<string, Executor>): Promise<QueueTask> {
    const id = await enqueue(db, { workspaceId, projectId, kind: 'ingest_referrals', payload: {} });
    await scoped([id], executors).runOnce();
    return read(id);
  }

  it('holds a task paused by the daily platform spend until the next UTC day without using an attempt', async () => {
    const paused = await runOne({
      ingest_referrals: async () => {
        throw new ApiError(503, 'Paused', { code: 'platform_spend_paused' });
      },
    });
    expect(paused).toMatchObject({
      status: 'retry_wait',
      attempt_count: 0,
      error_code: 'platform_spend_paused',
    });
    const [today, due] = [new Date(paused.updated_at), new Date(paused.available_at)];
    expect((due.getUTCDay() - today.getUTCDay() + 7) % 7).toBe(1);
    expect(due.getUTCHours()).toBe(0);
  });

  it('retries a failed attempt, then fails a thrown string at the attempt budget with its text', async () => {
    const retried = await runOne({ ingest_referrals: failing });
    expect(retried).toMatchObject({
      status: 'retry_wait',
      attempt_count: 1,
      error_code: policy.analytics.retry_error,
      error_detail: 'projection failed',
      lease_owner: null,
    });

    await db
      .updateTable('analytics_tasks')
      .set({ attempt_count: retried.max_attempts - 1, status: 'queued', available_at: new Date(0) })
      .where('id', '=', retried.id)
      .execute();
    const refusing: Executor = async () => {
      throw 'quota refused';
    };
    await scoped([retried.id], { ingest_referrals: refusing }).runOnce();
    const exhausted = await db
      .selectFrom('analytics_tasks')
      .selectAll()
      .where('id', '=', retried.id)
      .executeTakeFirstOrThrow();
    expect(exhausted).toMatchObject({
      status: 'failed',
      error_code: policy.task_queue.max_attempts_error,
      error_detail: 'quota refused',
    });
    expect(exhausted.completed_at).not.toBeNull();
  });

  it('fails a kind with no executor without retrying it', async () => {
    const { ingest_referrals: _removed, ...rest } = EXECUTORS;
    const id = await enqueue(db, { workspaceId, projectId, kind: 'ingest_referrals', payload: {} });
    await worker(rest).runOnce();
    expect(await read(id)).toMatchObject({
      status: 'failed',
      attempt_count: 1,
      error_code: policy.analytics.executor_not_wired_error,
    });
  });

  it.each([
    {
      name: 'a statement timeout',
      settings,
      executor: (async () => {
        throw Object.assign(new Error('canceling statement due to statement timeout'), {
          code: '57014',
        });
      }) satisfies Executor,
      code: 'query_timeout',
    },
    {
      name: 'a run past its time limit',
      settings: { ...settings, taskMaxRuntimeSeconds: 0 },
      executor: (async (_task, context) => {
        await context.checkCancelled('batch');
      }) satisfies Executor,
      code: 'runtime_exceeded',
    },
  ])('retries $name once, then fails it without spending the rest of the budget', async (row) => {
    const id = await enqueue(db, { workspaceId, projectId, kind: 'ingest_referrals', payload: {} });
    const run = () => scoped([id], { ingest_referrals: row.executor }, row.settings).runOnce();
    await run();
    expect(await read(id)).toMatchObject({ status: 'retry_wait', attempt_count: 1 });
    await db
      .updateTable('analytics_tasks')
      .set({ available_at: new Date(0) })
      .where('id', '=', id)
      .execute();
    await run();
    expect(await read(id)).toMatchObject({
      status: 'failed',
      attempt_count: 2,
      error_code: row.code,
    });
  });

  it.each([
    { before: '', after: 'runner_stopped', deadline: false },
    { before: 'lease_expired', after: 'lease_expired', deadline: false },
    { before: '', after: 'runner_stopped', deadline: true },
  ])(
    'returns a task stopped with its runner to the queue without charging an attempt, keeping a crash-suspect mark ($before, deadline $deadline)',
    async ({ before, after, deadline }) => {
      const id = await enqueue(db, {
        workspaceId,
        projectId,
        kind: 'ingest_referrals',
        payload: {},
      });
      await db
        .updateTable('analytics_tasks')
        .set({ error_code: before })
        .where('id', '=', id)
        .execute();
      const stop = new AbortController();
      const stopping: Executor = async (_task, context) => {
        if (!deadline) {
          stop.abort();
          await context.checkCancelled('batch');
          return;
        }
        stop.abort(new DOMException('lane deadline', 'TimeoutError'));
        stop.signal.throwIfAborted();
      };
      await new AnalyticsWorker(db, settings, {
        owner: 'worker-test',
        executors: { ingest_referrals: stopping },
        taskScope: { workspaceId, taskIds: [id] },
        signal: stop.signal,
      }).runOnce();
      expect(await read(id)).toMatchObject({
        status: 'retry_wait',
        attempt_count: 0,
        error_code: after,
        lease_owner: null,
      });
    },
  );

  it('writes nothing for a row cancelled mid-run', async () => {
    const cancelling: Executor = async (task, context) => {
      await db
        .updateTable('analytics_tasks')
        .set({ status: 'cancelled' })
        .where('id', '=', task.id)
        .execute();
      await context.checkCancelled('batch');
    };
    expect(await runOne({ ingest_referrals: cancelling })).toMatchObject({
      status: 'cancelled',
      attempt_count: 0,
    });
  });

  it('writes nothing once the lease moved to another owner', async () => {
    const stolen: Executor = async (task) => {
      await db
        .updateTable('analytics_tasks')
        .set({ lease_owner: 'sweeper-reclaimed' })
        .where('id', '=', task.id)
        .execute();
    };
    const { records, result } = await capturingLogs(() => runOne({ ingest_referrals: stolen }));
    expect(result).toMatchObject({
      status: 'running',
      lease_owner: 'sweeper-reclaimed',
      attempt_count: 0,
    });
    expect(records.filter((record) => record.task_id === result.id)).toEqual([
      expect.objectContaining({
        event: 'lane_lease_lost',
        lane: 'analytics_tasks',
        workspace_id: workspaceId,
        attempt: 0,
        phase: 'fence',
      }),
    ]);
  });

  it('logs a failed attempt by class, code, phase, attempt and elapsed time, never its message', async () => {
    class ProviderTimeout extends Error {
      readonly code = 'provider_timeout';
    }
    const timingOut: Executor = async () => {
      throw new ProviderTimeout('upstream said: secret-body');
    };
    const { records, result } = await capturingLogs(() => runOne({ ingest_referrals: timingOut }));
    expect(result).toMatchObject({ status: 'retry_wait', attempt_count: 1 });
    const logged = records.filter((record) => record.task_id === result.id);
    expect(logged).toEqual([
      expect.objectContaining({
        event: 'lane_task_failed',
        level: 'warning',
        lane: 'analytics_tasks',
        workspace_id: workspaceId,
        attempt: 1,
        phase: 'ingest_referrals',
        outcome: 'retry',
        error_class: 'ProviderTimeout',
        error_code: 'provider_timeout',
        elapsed_ms: expect.any(Number),
      }),
    ]);
    expect(JSON.stringify(logged)).not.toContain('secret-body');
  });
});

async function capturingLogs<T>(run: () => Promise<T>) {
  const records: Record<string, unknown>[] = [];
  const restore = setLogSink((line) => records.push(JSON.parse(line) as Record<string, unknown>));
  try {
    return { records, result: await run() };
  } finally {
    setLogSink(restore);
  }
}

describe('retry backoff', () => {
  const backoff = { retryDelaySeconds: 30, retryMaxDelaySeconds: 900 };
  it('doubles the wait per failed attempt up to the cap, jittered into its upper half', () => {
    expect([1, 2, 3, 10].map((attempt) => retryDelayMs(attempt, backoff, () => 1))).toEqual([
      30_000, 60_000, 120_000, 900_000,
    ]);
    expect([1, 2, 3, 10].map((attempt) => retryDelayMs(attempt, backoff, () => 0))).toEqual([
      15_000, 30_000, 60_000, 450_000,
    ]);
  });
  it('refuses a retry cap below the base delay', () => {
    expect(() => loadWorkerSettings({ ANALYTICS_RETRY_MAX_DELAY_SECONDS: '10' })).toThrow(
      'retry_max_delay_seconds must not be below retry_delay_seconds',
    );
    expect(
      loadWorkerSettings({ ANALYTICS_RETRY_MAX_DELAY_SECONDS: '30' }).retryMaxDelaySeconds,
    ).toBe(30);
  });
});

describe('analytics kind registry', () => {
  it('enqueues every registered kind into analytics_tasks with the default attempt budget', async () => {
    for (const kind of ANALYTICS_KIND_NAMES)
      await enqueueTask(db, { workspaceId, projectId, kind, payload: {}, keyParts: [projectId] });
    const rows = await db
      .selectFrom('analytics_tasks')
      .select(['task_kind', 'max_attempts'])
      .where('workspace_id', '=', workspaceId)
      .orderBy('task_kind')
      .execute();
    expect(rows).toEqual(
      [
        'ai_referrals_snapshot_refresh',
        'ai_traffic_insights_refresh',
        'alert_delivery',
        'alert_evaluation',
        'answer_perception',
        'bot_ip_range_refresh',
        'bot_request_retention_sweep',
        'classify_referrals',
        'commerce_catalog_projection',
        'commerce_competitor_discovery',
        'content_angle_refresh',
        'crawl_log_pull',
        'crawl_log_rollup_refresh',
        'crawl_log_upload_abandon_sweep',
        'demand_snapshot_refresh',
        'fact_verification',
        'ingest_referrals',
        'internal_link_judgment',
        'internal_link_prepare',
        'internal_link_publish',
        'meta_suggestions',
        'opportunity_refresh',
        'opportunity_verification',
        'page_fetch',
        'performance_range_projection',
        'rank_tracking_checks',
        'referral_retention_sweep',
        'search_intelligence_acquisition',
        'source_page_inspection',
        'traffic_snapshot_refresh',
        'web_analytics_snapshot_refresh',
      ].map((task_kind) => ({ task_kind, max_attempts: 3 })),
    );
  });
});
