import { describe, expect, it } from 'vitest';
import { auditWorkerHarness } from './audit-worker-fixtures.ts';
import { record } from '../src/db/json.ts';

const { db, seed, worker, ready, stored } = auditWorkerHarness();

const ANSWER = {
  text: 'Acme Running is the pick.',
  markdown: 'Acme Running is the pick.',
  sources: [{ url: 'https://acme.example/shoes', label: 'Acme shoes' }],
};
const task = (status: string, extra: Record<string, unknown> = {}) =>
  Response.json({
    task: {
      id: 'cloro-task',
      taskType: 'GEMINI',
      status,
      priority: 1,
      createdAt: '',
      latencyMs: null,
    },
    credits: { creditsToCharge: 4, creditsCharged: null },
    ...extra,
  });

type Call = { method: string; path: string; body: Record<string, unknown> | null };
function cloro(replies: ((call: Call) => Response)[]) {
  const calls: Call[] = [];
  const send: typeof fetch = async (input, init) => {
    const call = {
      method: init?.method ?? 'GET',
      path: new URL(String(input)).pathname,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    };
    calls.push(call);
    const reply = replies[calls.length - 1];
    if (!reply) throw new Error(`unexpected call ${call.method} ${call.path}`);
    return reply(call);
  };
  return { calls, send };
}

describe('cloro answers through its async task queue', () => {
  it('submits once, polls while queued, and stores the completed answer without a second attempt', async () => {
    const t = await seed(true, [], 'gemini_cloro');
    let tick = Date.now();
    const { calls, send } = cloro([
      () => task('QUEUED'),
      () => task('PROCESSING'),
      () =>
        task('COMPLETED', {
          task: {
            id: 'cloro-task',
            taskType: 'GEMINI',
            status: 'COMPLETED',
            priority: 1,
            createdAt: '',
            latencyMs: 21316,
          },
          credits: { creditsToCharge: 4, creditsCharged: 4 },
          response: ANSWER,
        }),
    ]);
    const w = worker(t, send, undefined, () => new Date(tick));
    await w.runOnce();
    expect(await stored(t.task.id)).toMatchObject({
      status: 'awaiting_provider_result',
      provider_task_id: 'cloro-task',
      attempt_count: 1,
    });
    for (const _ of [1, 2]) {
      tick += 60000;
      await ready(t.task.id);
      await w.runOnce();
    }
    const done = await stored(t.task.id);
    expect(done).toMatchObject({ status: 'succeeded', attempt_count: 1, latency_ms: 21316 });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'POST /v1/async/task',
      'GET /v1/async/task/cloro-task',
      'GET /v1/async/task/cloro-task',
    ]);
    expect(calls[0]!.body).toEqual({
      taskType: 'GEMINI',
      idempotencyKey: done.provider_submission_ref,
      deliverWithinMinutes: 1380,
      payload: { prompt: t.task.prompt_text, country: 'US', include: { markdown: true } },
    });
    const artifact = await db
      .selectFrom('raw_response_artifacts')
      .select(['answer_text', 'citations', 'provider_metadata'])
      .where('task_id', '=', t.task.id)
      .executeTakeFirstOrThrow();
    expect(artifact.answer_text).toBe('Acme Running is the pick.');
    expect(artifact.citations).toMatchObject([{ domain: 'acme.example' }]);
    expect(record(artifact.provider_metadata)).toMatchObject({
      id: 'cloro-task',
      credits_charged: 4,
    });
  });

  it('resubmits an unanswered submission under the same key and adopts the task cloro already holds', async () => {
    const t = await seed(true, [], 'gemini_cloro');
    let tick = Date.now();
    const { calls, send } = cloro([
      () => {
        throw new TypeError('fetch failed');
      },
      () =>
        Response.json(
          {
            success: false,
            error: { code: 'RESOURCE_ALREADY_EXISTS', details: { taskId: 'cloro-task' } },
          },
          { status: 409 },
        ),
    ]);
    const w = worker(t, send, undefined, () => new Date(tick));
    await w.runOnce();
    expect(await stored(t.task.id)).toMatchObject({
      status: 'submission_uncertain',
      provider_task_id: '',
      attempt_count: 1,
    });
    tick += 60000;
    await ready(t.task.id);
    await w.runOnce();
    expect(await stored(t.task.id)).toMatchObject({
      status: 'awaiting_provider_result',
      provider_task_id: 'cloro-task',
      attempt_count: 1,
    });
    expect(calls[1]!.body!.idempotencyKey).toBe(calls[0]!.body!.idempotencyKey);
  });

  it('stores a completed answer that reports no latency', async () => {
    const t = await seed(true, [], 'gemini_cloro');
    let tick = Date.now();
    const { calls, send } = cloro([
      () => task('QUEUED'),
      () => new Response('', { status: 524 }),
      () => task('COMPLETED', { response: ANSWER }),
    ]);
    const w = worker(t, send, undefined, () => new Date(tick));
    await w.runOnce();
    for (const _ of [1, 2]) {
      tick += 600000;
      await ready(t.task.id);
      await w.runOnce();
    }
    expect(await stored(t.task.id)).toMatchObject({ status: 'succeeded', latency_ms: null });
    expect(calls).toHaveLength(3);
  });

  it.each([
    ['PROMPT_REFUSED', 'content_filter'],
    ['DELIVERY_DEADLINE_EXCEEDED', 'timeout'],
    ['INTERNAL_SERVER_ERROR', 'server_error'],
    ['constructor', 'server_error'],
  ])(
    'fails a task cloro ended with %s as %s, once, and leaves the connection running',
    async (code, errorCode) => {
      const t = await seed(true, [], 'gemini_cloro');
      let tick = Date.now();
      const { calls, send } = cloro([
        () => task('QUEUED'),
        () => task('FAILED', { response: { error: { code, message: 'ended' } } }),
      ]);
      const w = worker(t, send, undefined, () => new Date(tick));
      await w.runOnce();
      tick += 60000;
      await ready(t.task.id);
      await w.runOnce();
      expect(await stored(t.task.id)).toMatchObject({
        status: 'failed',
        error_code: errorCode,
        attempt_count: 1,
      });
      expect(calls).toHaveLength(2);
      const connection = await db
        .selectFrom('provider_connections')
        .select('paused_at')
        .where('workspace_id', '=', t.workspaceId)
        .where('transport_provider', '=', 'cloro')
        .executeTakeFirstOrThrow();
      expect(connection.paused_at).toBeNull();
    },
  );

  it('fails a task cloro dropped for lack of credit and pauses the connection', async () => {
    const t = await seed(true, [], 'gemini_cloro');
    let tick = Date.now();
    const { send } = cloro([
      () => task('QUEUED'),
      () =>
        task('FAILED', {
          response: { error: { code: 'INSUFFICIENT_CREDITS', message: 'Insufficient credits' } },
        }),
    ]);
    const w = worker(t, send, undefined, () => new Date(tick));
    await w.runOnce();
    tick += 60000;
    await ready(t.task.id);
    await w.runOnce();
    expect(await stored(t.task.id)).toMatchObject({
      status: 'failed',
      error_code: 'provider_account_unavailable',
    });
    const connection = await db
      .selectFrom('provider_connections')
      .select('paused_at')
      .where('workspace_id', '=', t.workspaceId)
      .where('transport_provider', '=', 'cloro')
      .executeTakeFirstOrThrow();
    expect(connection.paused_at).toBeInstanceOf(Date);
  });
});
