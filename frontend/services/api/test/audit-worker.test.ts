import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { auditTenant, auditTestKey } from './audit-fixtures.ts';
import { auditWorkerHarness } from './audit-worker-fixtures.ts';
import { sql } from 'kysely';
import { auditPolicy } from '../src/audits/config.ts';
import { providerPolicy } from '../src/providers/config.ts';
import { searchPolicy } from '../src/search-surfaces/dataforseo.ts';
import { createAudits } from '../src/audits/creation.ts';
import { auditInput } from '../src/audits/inputs.ts';
import { AuditWorker } from '../src/audits/worker.ts';
import { deriveExecution } from '../src/audits/derivation.ts';
import { finalizeAudit } from '../src/audits/finalization.ts';
import { record } from '../src/db/json.ts';
import { drainLanes } from '../src/workers/runner.ts';
import { SiteHealthWorker } from '../src/workers/site-health-worker.ts';
import { SiteFixtures } from './site-health-fixtures.ts';
import { prompt } from './prompt-fixtures.ts';
const { db, fixtures, runtime, workspaces, tasks, seed, worker, ready, stored } =
  auditWorkerHarness();
describe('leased audit worker phases', () => {
  it.each([
    { elapsed: 60, liveLimit: 600, expired: true },
    { elapsed: 61, liveLimit: 600, expired: true },
    { elapsed: 59, liveLimit: 1, expired: false },
  ])(
    'uses the frozen run deadline at $elapsed seconds (live limit $liveLimit)',
    async ({ elapsed, liveLimit, expired }) => {
      const t = await seed(),
        at = new Date();
      const audit = await db
        .selectFrom('audits')
        .select('configuration')
        .where('id', '=', t.auditId)
        .executeTakeFirstOrThrow();
      await db
        .updateTable('audits')
        .set({
          status: 'running',
          started_at: new Date(at.getTime() - elapsed * 1000),
          configuration: JSON.stringify({ ...record(audit.configuration), max_run_seconds: 60 }),
        })
        .where('id', '=', t.auditId)
        .execute();
      let calls = 0;
      await worker(
        t,
        async () => {
          calls++;
          return Response.json({
            status: 'completed',
            output: [
              { type: 'message', content: [{ type: 'output_text', text: 'Acme Running.' }] },
            ],
          });
        },
        { ...runtime, audits: { ...runtime.audits, max_run_seconds: liveLimit } },
        () => at,
      ).runOnce();
      expect(calls).toBe(expired ? 0 : 1);
      expect(await stored(t.task.id)).toMatchObject(
        expired
          ? { status: 'failed', error_code: 'run_deadline_exceeded', attempt_count: 0 }
          : { status: 'succeeded', attempt_count: 1 },
      );
    },
  );
  it('makes one direct call per lease, persists a retry, and retains both actual attempts on success', async () => {
    const t = await seed();
    let calls = 0;
    const w = worker(t, async () => {
      calls++;
      if (calls === 1) throw new TypeError('transport failed');
      return Response.json({
        id: 'response-id',
        status: 'completed',
        output: [
          {
            type: 'message',
            content: [
              { type: 'output_text', text: 'Acme Running suits road use.', annotations: [] },
            ],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      });
    });
    expect(await w.runOnce()).toBe(1);
    expect(await stored(t.task.id)).toMatchObject({
      status: 'retry_wait',
      attempt_count: 1,
      error_code: 'connection',
    });
    expect(calls).toBe(1);
    await ready(t.task.id);
    await w.runOnce();
    expect(await stored(t.task.id)).toMatchObject({ status: 'succeeded', attempt_count: 2 });
    const attempts = await db
      .selectFrom('provider_attempts')
      .select(['status', 'attempt_number'])
      .where('task_id', '=', t.task.id)
      .orderBy('attempt_number')
      .execute();
    expect(attempts).toEqual([
      { status: 'failed', attempt_number: 1 },
      { status: 'succeeded', attempt_number: 2 },
    ]);
    expect(calls).toBe(2);
  });
  it('retries an answer truncated before any text, then fails it without a scored observation', async () => {
    const t = await seed();
    let calls = 0;
    const w = worker(t, async () => {
      calls++;
      return Response.json({
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'reasoning', summary: [] }],
        usage: { input_tokens: 40, output_tokens: 800, total_tokens: 840 },
      });
    });
    const states = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      await ready(t.task.id);
      await w.runOnce();
      const task = await stored(t.task.id);
      states.push([task.status, task.attempt_count, task.error_code]);
    }
    expect(states).toEqual([
      ['retry_wait', 1, 'truncated_before_answer'],
      ['retry_wait', 2, 'truncated_before_answer'],
      ['failed', 3, 'truncated_before_answer'],
    ]);
    expect(calls).toBe(3);
    const attempts = await db
      .selectFrom('provider_attempts')
      .select(['status', 'error_code', 'artifact_id', 'usage'])
      .where('task_id', '=', t.task.id)
      .orderBy('attempt_number')
      .execute();
    expect(attempts).toEqual(
      Array.from({ length: 3 }, () => ({
        status: 'failed',
        error_code: 'truncated_before_answer',
        artifact_id: null,
        usage: expect.objectContaining({ uncached_input_tokens: 40, output_tokens: 800 }),
      })),
    );
    const observations = await Promise.all(
      (['raw_response_artifacts', 'response_analyses', 'brand_mentions'] as const).map((table) =>
        db
          .selectFrom(table)
          .select('id')
          .where('audit_id', '=', t.auditId)
          .execute()
          .then((rows) => [table, rows.length]),
      ),
    );
    expect(observations).toEqual([
      ['raw_response_artifacts', 0],
      ['response_analyses', 0],
      ['brand_mentions', 0],
    ]);
    const audit = await db
      .selectFrom('audits')
      .select(['completed_count', 'failed_count'])
      .where('id', '=', t.auditId)
      .executeTakeFirstOrThrow();
    expect(audit).toEqual({ completed_count: 0, failed_count: 1 });
  });
  const saved = { status: 'succeeded', error_code: '' };
  const unsaved = { status: 'failed', error_code: 'result_unsaved' };
  it.each([
    ['08006', 1, saved, null],
    ['53200', 1, saved, null],
    ['57P02', 1, saved, null],
    ['57P03', 1, saved, null],
    ['defect', Infinity, unsaved, { output_tokens: 5 }],
  ])(
    'asks once for an answer whose save fails with %s',
    async (code, failures, expected, usage) => {
      const t = await seed();
      let calls = 0;
      let saves = 0;
      let prepared = 0;
      const w = worker(
        t,
        async () => {
          calls++;
          return Response.json({
            status: 'completed',
            output: [
              { type: 'message', content: [{ type: 'output_text', text: 'Acme Running.' }] },
            ],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          });
        },
        undefined,
        undefined,
        {
          prepare: async () => {
            prepared++;
            return async (...input) => {
              saves++;
              if (saves <= failures) throw Object.assign(new Error('save failed'), { code });
              return deriveExecution(...input);
            };
          },
        },
      );
      await w.runOnce();
      expect(await stored(t.task.id)).toMatchObject({ ...expected, attempt_count: 1 });
      expect({ calls, prepared }).toEqual({ calls: 1, prepared: 1 });
      const attempts = await db
        .selectFrom('provider_attempts')
        .select('usage')
        .where('task_id', '=', t.task.id)
        .execute();
      expect(attempts).toMatchObject([{ usage }]);
    },
  );
  it('keeps the cost of a charged attempt that failed before the answer that succeeded', async () => {
    const t = await seed();
    let calls = 0;
    const w = worker(t, async () => {
      calls++;
      return Response.json({
        status: 'completed',
        output:
          calls === 1
            ? []
            : [{ type: 'message', content: [{ type: 'output_text', text: 'Acme Running.' }] }],
        usage: { input_tokens: 10, output_tokens: calls, total_tokens: 10 + calls },
      });
    });
    await w.runOnce();
    await ready(t.task.id);
    await db
      .updateTable('audit_tasks')
      .set({ status: 'failed', completed_at: new Date() })
      .where('audit_id', '=', t.auditId)
      .where('id', '!=', t.task.id)
      .execute();
    await w.runOnce();
    const audit = await db
      .selectFrom('audits')
      .select(['status', 'completed_count'])
      .where('id', '=', t.auditId)
      .executeTakeFirstOrThrow();
    expect(audit).toEqual({ status: 'partially_completed', completed_count: 1 });
    const failed = await db
      .selectFrom('provider_attempts')
      .select(['attempt_number', 'usage'])
      .where('task_id', '=', t.task.id)
      .where('usage', 'is not', null)
      .execute();
    expect(failed).toEqual([
      { attempt_number: 1, usage: expect.objectContaining({ output_tokens: 1 }) },
    ]);
    const answers = await db
      .selectFrom('raw_response_artifacts as answer')
      .leftJoin('execution_cost_projections as cost', 'cost.raw_response_artifact_id', 'answer.id')
      .select(['answer.task_id', 'cost.output_tokens'])
      .where('answer.audit_id', '=', t.auditId)
      .execute();
    expect(answers).toEqual([{ task_id: t.task.id, output_tokens: 2 }]);
  });
  it.each([
    {
      engine: 'dataforseo',
      surface: true,
      refusal: () => Response.json({ status_code: 20000, tasks: [{ status_code: 40201 }] }),
    },
    {
      engine: 'openai',
      surface: false,
      refusal: () =>
        Response.json(
          {
            error: {
              message:
                'You exceeded your current quota, please check your plan and billing details.',
              type: 'insufficient_quota',
              code: 'insufficient_quota',
            },
          },
          { status: 429 },
        ),
    },
  ])(
    'stops the remaining $engine answers after the provider refuses the account',
    async ({ engine, surface, refusal }) => {
      const t = await seed(surface, ['Which trail shoes grip on wet rock?']);
      let calls = 0;
      const w = worker(t, async () => {
        calls++;
        return refusal();
      });
      await w.runOnce();
      const [next] = await db
        .selectFrom('audit_tasks')
        .select('id')
        .where('audit_id', '=', t.auditId)
        .where('id', '!=', t.task.id)
        .execute();
      await ready(next!.id);
      await w.runOnce();

      expect(calls).toBe(1);
      expect(await stored(t.task.id)).toMatchObject({
        status: 'failed',
        error_code: 'provider_account_unavailable',
      });
      expect(await stored(next!.id)).toMatchObject({
        status: 'failed',
        error_code: 'provider_account_unavailable',
        attempt_count: 0,
      });
      expect(
        await db
          .selectFrom('provider_connections')
          .select('pause_reason')
          .where('workspace_id', '=', t.workspaceId)
          .where('transport_provider', '=', engine)
          .executeTakeFirstOrThrow(),
      ).toEqual({ pause_reason: 'provider_account' });
    },
  );
  it('recovers an uncertain paid submission by exact tag and then GET, never repeating task_post', async () => {
    const t = await seed(true),
      methods: string[] = [];
    let tick = Date.now();
    const w = worker(
      t,
      async (input, options) => {
        const url = String(input);
        methods.push(`${options?.method} ${url}`);
        if (url.endsWith('/task_post')) throw new TypeError('submission receipt lost');
        if (url.endsWith('/id_list')) {
          const current = await stored(t.task.id);
          return Response.json({
            status_code: 20000,
            tasks: [
              {
                status_code: 20000,
                result: [
                  {
                    id: 'provider-id',
                    cost: 0.0018,
                    metadata: {
                      tag: current.provider_submission_ref,
                      api: 'ai_optimization',
                      se: 'chat_gpt',
                      function: 'llm_scraper',
                    },
                  },
                ],
              },
            ],
          });
        }
        return Response.json({
          status_code: 20000,
          tasks: [
            {
              id: 'provider-id',
              status_code: 20000,
              result: [
                {
                  markdown: 'Acme Running shoes are available.',
                  fan_out_queries: ['  running shoes  ', 'running shoes'],
                  sources: [{ url: 'https://acme.example/shoes' }],
                },
              ],
            },
          ],
        });
      },
      runtime,
      () => new Date(tick),
    );
    await w.runOnce();
    expect(await stored(t.task.id)).toMatchObject({
      status: 'submission_uncertain',
      attempt_count: 1,
      provider_task_id: '',
    });
    await db
      .updateTable('audit_tasks')
      .set({ provider_task_submitted_at: new Date(Date.now() - 120000), available_at: new Date(0) })
      .where('id', '=', t.task.id)
      .execute();
    tick += 2000;
    await w.runOnce();
    expect(await stored(t.task.id)).toMatchObject({
      status: 'awaiting_provider_result',
      provider_task_id: 'provider-id',
      provider_poll_count: 0,
      attempt_count: 1,
    });
    tick += 2000;
    await ready(t.task.id);
    await w.runOnce();
    expect(await stored(t.task.id)).toMatchObject({ status: 'succeeded', attempt_count: 1 });
    expect(methods.map((value) => value.split('/').at(-1))).toEqual([
      'task_post',
      'id_list',
      'provider-id',
    ]);
    expect(methods.filter((value) => value.includes('/task_post'))).toHaveLength(1);
    const artifact = await db
      .selectFrom('raw_response_artifacts')
      .selectAll()
      .where('task_id', '=', t.task.id)
      .executeTakeFirstOrThrow();
    expect(record(artifact.usage).provider_cost_microusd).toBe(1800);
    expect(record(artifact.provider_metadata)).toMatchObject({
      fanout_availability: 'queries_available',
      query_text_available: true,
    });
    const analysis = await db
      .selectFrom('response_analyses')
      .selectAll()
      .where('task_id', '=', t.task.id)
      .executeTakeFirstOrThrow();
    expect(analysis).toMatchObject({
      artifact_id: artifact.id,
      audit_id: t.task.audit_id,
      workspace_id: t.task.workspace_id,
      fanout_state: 'queries_available',
      fanout_queries: ['running shoes', 'running shoes'],
      fanout_event_count: 2,
      fanout_event_source: 'raw_artifact',
      fanout_projection_version: 'fanout-1',
    });
    await w.runOnce();
    expect(
      await db
        .selectFrom('response_analyses')
        .select('id')
        .where('task_id', '=', t.task.id)
        .execute(),
    ).toEqual([{ id: analysis.id }]);
  });
  it('parks capacity without dispatch, attempt evidence or retry spending', async () => {
    const t = await seed();
    let calls = 0;
    const w = worker(
      t,
      async () => {
        calls++;
        throw new Error('Unexpected dispatch');
      },
      { ...runtime, audits: { ...runtime.audits, per_transport_concurrency: 0 } },
    );
    await w.runOnce();
    expect(calls).toBe(0);
    expect(await stored(t.task.id)).toMatchObject({
      status: 'capacity_wait',
      attempt_count: 0,
      lease_owner: null,
    });
    expect(
      await db
        .selectFrom('provider_attempts')
        .select('id')
        .where('task_id', '=', t.task.id)
        .execute(),
    ).toHaveLength(0);
  });
  it('leaves a parked audit unfinalized and finalizes it when its last task ends', async () => {
    const t = await seed();
    const open = () =>
      db
        .updateTable('audit_tasks')
        .set({ available_at: new Date(0) })
        .where('audit_id', '=', t.auditId)
        .execute();
    await open();
    let finalized = 0;
    const run = (perTransport: number) =>
      new AuditWorker(
        db,
        {
          ...runtime,
          audits: {
            ...runtime.audits,
            worker_concurrency: 10,
            per_transport_concurrency: perTransport,
          },
        },
        auditTestKey,
        {
          execution: deriveExecution,
          finalize: (workspaceId, auditId) => {
            finalized++;
            return finalizeAudit(db, workspaceId, auditId, async () => {});
          },
        },
        {
          owner: 'worker',
          taskScope: t,
          env: {},
          send: async () =>
            Response.json({
              status: 'completed',
              output: [
                { type: 'message', content: [{ type: 'output_text', text: 'Acme Running.' }] },
              ],
            }),
        },
      ).runOnce();
    const audit = () =>
      db
        .selectFrom('audits')
        .select(['status', 'completed_count'])
        .where('id', '=', t.auditId)
        .executeTakeFirstOrThrow();
    expect(await run(0)).toBe(3);
    expect(finalized).toBe(0);
    expect(await audit()).toEqual({ status: 'running', completed_count: 0 });
    await open();
    expect(await run(10)).toBe(3);
    expect(finalized).toBe(3);
    expect(await audit()).toEqual({ status: 'completed', completed_count: 3 });
  });
  it('does not write off a paid submission at the run cap; the poll ceiling and recovery deadline bound it', async () => {
    const t = await seed(true);
    await db
      .updateTable('audits')
      .set({ status: 'running', started_at: new Date(Date.now() - 7200000) })
      .where('id', '=', t.auditId)
      .execute();
    await db
      .updateTable('audit_tasks')
      .set({
        provider_submission_ref: 'paid-intent',
        provider_task_submitted_at: new Date(Date.now() - 60000),
        provider_connection_id: record(t.task.provider_route_snapshot).connection_id as string,
      })
      .where('id', '=', t.task.id)
      .execute();
    await worker(t, async () => Response.json({ status_code: 20000, tasks: [] })).runOnce();
    expect((await stored(t.task.id)).error_code).not.toBe('poll_ceiling_exceeded');
  });
  it('closes expired scraper recovery with retained charge and no provider or analysis call', async () => {
    const t = await seed(true);
    let calls = 0;
    await db
      .updateTable('audit_tasks')
      .set({
        provider_submission_ref: 'paid-intent',
        provider_task_submitted_at: new Date(Date.now() - 96 * 3600000),
        provider_connection_id: record(t.task.provider_route_snapshot).connection_id as string,
        provider_metadata: JSON.stringify({ provider_submission_cost_microusd: 1800 }),
      })
      .where('id', '=', t.task.id)
      .execute();
    const w = worker(t, async () => {
      calls++;
      throw new Error('Unexpected provider call');
    });
    await w.runOnce();
    expect(calls).toBe(0);
    expect(await stored(t.task.id)).toMatchObject({
      status: 'failed',
      error_code: 'submission_unreconciled',
    });
    const artifact = await db
      .selectFrom('raw_response_artifacts')
      .selectAll()
      .where('task_id', '=', t.task.id)
      .executeTakeFirstOrThrow();
    expect(record(artifact.usage).provider_cost_microusd).toBe(1800);
    expect(
      await db
        .selectFrom('response_analyses')
        .select('id')
        .where('task_id', '=', t.task.id)
        .execute(),
    ).toHaveLength(0);
  });
  it('settles every claimed task when finalizing their audit fails', async () => {
    const t = await seed();
    await db
      .updateTable('audit_tasks')
      .set({ available_at: new Date(0) })
      .where('audit_id', '=', t.auditId)
      .execute();
    let calls = 0;
    const w = new AuditWorker(
      db,
      { ...runtime, audits: { ...runtime.audits, worker_concurrency: 2 } },
      auditTestKey,
      {
        execution: deriveExecution,
        finalize: async () => {
          throw new Error('Connection terminated unexpectedly');
        },
      },
      {
        owner: 'worker',
        taskScope: t,
        send: async () => {
          calls++;
          if (calls === 2) await sleep(50);
          return Response.json({
            status: 'completed',
            output: [
              { type: 'message', content: [{ type: 'output_text', text: 'Acme Running.' }] },
            ],
          });
        },
      },
    );
    expect(await w.runOnce()).toBe(2);
    const settled = await db
      .selectFrom('audit_tasks')
      .select('status')
      .where('audit_id', '=', t.auditId)
      .execute();
    expect(settled.map((task) => task.status).sort()).toEqual(['queued', 'succeeded', 'succeeded']);
  });
});
describe('audit drain refill', () => {
  it('refills a settled slot while a long answer is still in flight', async () => {
    const t = await seed();
    await db
      .updateTable('audit_tasks')
      .set({ available_at: new Date(0) })
      .where('audit_id', '=', t.auditId)
      .execute();
    const third = Promise.withResolvers<void>();
    let calls = 0;
    const w = new AuditWorker(
      db,
      { ...runtime, audits: { ...runtime.audits, worker_concurrency: 2 } },
      auditTestKey,
      { execution: deriveExecution, finalize: async () => {} },
      {
        owner: 'worker',
        taskScope: t,
        send: async () => {
          calls++;
          if (calls === 1) await third.promise;
          if (calls === 3) third.resolve();
          return Response.json({
            status: 'completed',
            output: [
              { type: 'message', content: [{ type: 'output_text', text: 'Acme Running.' }] },
            ],
          });
        },
      },
    );
    expect(await w.drain(() => true)).toBe(3);
    const settled = await db
      .selectFrom('audit_tasks')
      .select('status')
      .where('audit_id', '=', t.auditId)
      .execute();
    expect(settled.map((task) => task.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
  });
});
describe('audit failure codes', () => {
  it('fit every column that records them', async () => {
    const declared = [
      ...searchPolicy.surface.execution_failure_codes,
      ...searchPolicy.surface.terminal_outcomes,
      searchPolicy.surface.error_poll_ceiling_exceeded,
      searchPolicy.surface.error_submission_unreconciled,
      searchPolicy.surface.error_credential_unavailable,
      searchPolicy.constants.error_account_unavailable,
      searchPolicy.constants.error_result_unsaved,
      auditPolicy.constants.error_run_deadline,
      auditPolicy.constants.error_cancelled,
      auditPolicy.constants.error_no_connection,
      ...Object.values(providerPolicy.errors),
    ];
    const { rows: widths } = await sql<{ table_name: string; character_maximum_length: number }>`
      select table_name, character_maximum_length from information_schema.columns
      where table_schema = 'public' and column_name = 'error_code'
        and table_name in ('audit_tasks', 'provider_attempts', 'aio_observations')
      order by table_name`.execute(db);
    expect(widths.map((column) => column.table_name)).toEqual([
      'aio_observations',
      'audit_tasks',
      'provider_attempts',
    ]);
    for (const { table_name, character_maximum_length } of widths)
      expect({
        table_name,
        tooLong: declared.filter((code) => code.length > character_maximum_length),
      }).toEqual({ table_name, tooLong: [] });
  });
});
describe('audit runner lane', () => {
  it('answers queued tasks once each while a Site Health task holds the runner', async () => {
    const t = await auditTenant(db, fixtures);
    workspaces.push(t.workspaceId);
    for (const text of ['Which trail shoes grip mud?', 'Which shoes suit marathon training?'])
      await prompt(db, t.setId, text);
    const [auditId] = await createAudits(
      db,
      t.workspaceId,
      auditInput.parse({
        project_id: t.projectId,
        prompt_set_id: t.setId,
        engines: ['chatgpt'],
        repetitions: 1,
      }),
      {},
      runtime,
    );
    const queued = await db
      .selectFrom('audit_tasks')
      .select('id')
      .where('audit_id', '=', auditId!)
      .execute();
    tasks.push(...queued.map((task) => task.id));
    const site = new SiteFixtures(db);
    try {
      const seedCrawl = await site.crawl('running');
      const siteTask = await site.task(seedCrawl);
      const answered = Promise.withResolvers<boolean>();
      let answeredDuringCrawl = false;
      const crawler = new SiteHealthWorker(db, {
        taskScope: { workspaceId: seedCrawl.workspaceId, crawlId: seedCrawl.crawlId },
        executors: {
          link_metrics: async () => {
            answeredDuringCrawl = await Promise.race([answered.promise, sleep(3000, false)]);
          },
        },
      });
      let calls = 0;
      const audits = worker(
        { workspaceId: t.workspaceId, auditId: auditId! },
        async () => {
          calls++;
          await sleep(20);
          return Response.json({
            status: 'completed',
            output: [
              { type: 'message', content: [{ type: 'output_text', text: 'Acme Running.' }] },
            ],
          });
        },
        { ...runtime, audits: { ...runtime.audits, worker_concurrency: 2 } },
      );
      await drainLanes(
        [
          {
            name: 'site-health',
            group: 'web-fetch',
            run: (canAdmit) => crawler.drain(1, canAdmit),
          },
          {
            name: 'audits',
            run: async (canAdmit) => {
              const claimed = await audits.drain(canAdmit);
              if (!claimed) answered.resolve(true);
              return claimed;
            },
          },
        ],
        {
          signal: new AbortController().signal,
          deadline: performance.now() + 20_000,
          firstLane: 0,
        },
      );
      expect(answeredDuringCrawl).toBe(true);
      expect(calls).toBe(3);
      const rows = await db
        .selectFrom('audit_tasks')
        .select(['status', 'attempt_count', 'lease_owner'])
        .where('audit_id', '=', auditId!)
        .execute();
      expect(rows).toEqual(
        Array.from({ length: 3 }, () => ({
          status: 'succeeded',
          attempt_count: 1,
          lease_owner: null,
        })),
      );
      expect(
        await db
          .selectFrom('site_crawl_tasks')
          .select(['status', 'attempt_count', 'lease_owner'])
          .where('id', '=', siteTask)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: 'succeeded', attempt_count: 1, lease_owner: null });
    } finally {
      await site.cleanup();
    }
  });
});
