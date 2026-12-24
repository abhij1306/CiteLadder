import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createAudits } from '../src/audits/creation.ts';
import { auditRuntime } from '../src/audits/config.ts';
import { auditInput } from '../src/audits/inputs.ts';
import { loadExecutionContext } from '../src/audits/execution-context.ts';
import { directRequest } from '../src/audits/surfaces/llm.ts';
import { frozenSurfaceRequest } from '../src/audits/surfaces/dataforseo.ts';
import { llmScraperSurface } from '../src/audits/surfaces/llm-scraper.ts';
import { commitSubmissionIntent } from '../src/audits/submission-intent.ts';
import { AuditQueue } from '../src/queue/audit-queue.ts';
import {
  createConnection,
  deleteConnection,
  updateConnection,
} from '../src/providers/connections.ts';
import { createConnectionInput, updateConnectionInput } from '../src/providers/inputs.ts';
import { acquireCapacity, releaseCapacity } from '../src/providers/capacity.ts';
import { probeConnection } from '../src/providers/probes.ts';
import { record } from '../src/db/json.ts';
import { testDatabase } from './support.ts';
import { VisibilityFixtures } from './visibility-fixtures.ts';
import { auditTenant, auditTestKey, claimAsWorker } from './audit-fixtures.ts';
import { searchIntelligenceRun } from './search-intelligence-fixtures.ts';

const db = testDatabase(),
  fixtures = new VisibilityFixtures(db),
  runtime = auditRuntime({});
const queue = new AuditQueue(db, 120);
afterEach(async () => {
  await fixtures.cleanup();
});
afterAll(async () => {
  await db.destroy();
});
async function seed(surface = false) {
  const t = await auditTenant(db, fixtures);
  let connectionId = t.connectionId;
  if (surface) {
    const connection = await createConnection(
      db,
      t.workspaceId,
      t.userId,
      createConnectionInput.parse({
        transport_provider: 'dataforseo',
        api_login: 'test@example.com',
        api_password: 'test-password',
        routes: [{ logical_engine: 'chatgpt_search' }],
      }),
      auditTestKey,
      runtime.providers,
    );
    connectionId = connection.id;
    await probeConnection(
      db,
      t.workspaceId,
      connectionId,
      auditTestKey,
      runtime.providers,
      async () => ({ status: 200, body: { status_code: 20000, tasks: [] } }),
    );
  }
  const [id] = await createAudits(
    db,
    t.workspaceId,
    auditInput.parse({
      project_id: t.projectId,
      prompt_set_id: t.setId,
      engines: [surface ? 'chatgpt_search' : 'chatgpt'],
    }),
    {},
    runtime,
  );
  const [task] = await claimAsWorker(db, queue, 1, { workspaceId: t.workspaceId, auditId: id });
  expect(task?.audit_id).toBe(id);
  return { ...t, connectionId, task: task! };
}
async function connectedContext(o: {
  transport: string;
  engine: string;
  apiKey: string;
  probeBody: Record<string, unknown>;
}) {
  const t = await auditTenant(db, fixtures);
  const connection = await createConnection(
    db,
    t.workspaceId,
    t.userId,
    createConnectionInput.parse({
      transport_provider: o.transport,
      api_key: o.apiKey,
      routes: [{ logical_engine: o.engine }],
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
    async () => ({ status: 200, body: o.probeBody }),
  );
  const [id] = await createAudits(
    db,
    t.workspaceId,
    auditInput.parse({ project_id: t.projectId, prompt_set_id: t.setId, engines: [o.engine] }),
    {},
    runtime,
  );
  const [task] = await claimAsWorker(db, queue, 1, { workspaceId: t.workspaceId, auditId: id });
  return loadExecutionContext(db, task!, 'worker', runtime, auditTestKey, new Date());
}
describe('frozen audit execution identity', () => {
  it('builds the detached request from the stored plan despite mutable project and runtime edits', async () => {
    const t = await seed();
    await db
      .updateTable('projects')
      .set({ country_code: 'IN' })
      .where('id', '=', t.projectId)
      .execute();
    await db
      .updateTable('prompts')
      .set({ text: 'Changed later' })
      .where('id', '=', t.promptId)
      .execute();
    const context = await loadExecutionContext(
      db,
      t.task,
      t.task.lease_owner,
      {
        ...runtime,
        audits: { ...runtime.audits, audit_timeout_seconds: 1, audit_max_output_tokens: 5 },
      },
      auditTestKey,
      new Date(),
    );
    const request = directRequest(context!);
    expect(request).toMatchObject({
      prompt: 'Which running shoes suit road use?',
      country_code: 'US',
      timeout_seconds: runtime.audits.audit_timeout_seconds,
      max_output_tokens: runtime.audits.audit_max_output_tokens,
      retrieval_enabled: true,
      reasoning_effort: 'low',
    });
    const stored = await db
      .selectFrom('audit_tasks')
      .select('provider_route_snapshot')
      .where('id', '=', t.task.id)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(stored)).not.toContain('test-key');
  });
  it('carries the Claude thinking mode from the frozen task route into the request', async () => {
    const context = await connectedContext({
      transport: 'anthropic',
      engine: 'claude',
      apiKey: 'test-key',
      probeBody: { content: [{ type: 'text', text: 'ok' }] },
    });
    expect(directRequest(context!)).toMatchObject({
      logical_engine: 'claude',
      reasoning_effort: 'low',
      anthropic_thinking: 'between_tools',
    });
  });
  it('runs a cloro engine from its frozen route with the cloro key and endpoint', async () => {
    const context = await connectedContext({
      transport: 'cloro',
      engine: 'meta_ai',
      apiKey: 'cloro-test-key',
      probeBody: { remaining: 50, perCycle: null, cycleResetsAt: null },
    });
    expect([context?.secret, context?.endpoint]).toEqual([
      'cloro-test-key',
      'https://api.cloro.dev',
    ]);
    expect(directRequest(context!)).toMatchObject({
      logical_engine: 'meta_ai',
      transport_provider: 'cloro',
      transport_model: 'meta-ai',
      country_code: 'US',
    });
  });
  it('rejects a frozen connection from another workspace and never reselects a replacement', async () => {
    const t = await seed(),
      other = await auditTenant(db, fixtures);
    await db
      .updateTable('audit_tasks')
      .set({
        provider_route_snapshot: JSON.stringify({
          ...record(t.task.provider_route_snapshot),
          connection_id: other.connectionId,
        }),
      })
      .where('id', '=', t.task.id)
      .execute();
    await expect(
      loadExecutionContext(db, t.task, 'worker', runtime, auditTestKey, new Date()),
    ).rejects.toMatchObject({ code: 'provider_connection_missing' });
  });
  it('commits exactly one submission intent and binds polling to that credential revision', async () => {
    const t = await seed(true);
    const context = (await loadExecutionContext(
      db,
      t.task,
      'worker',
      runtime,
      auditTestKey,
      new Date(),
    ))!;
    const intents = await Promise.all(
      [1, 2].map(() => commitSubmissionIntent(db, context, t.task.lease_owner)),
    );
    expect(intents.map((intent) => intent?.fresh).sort()).toEqual([false, true]);
    const persisted = await db
      .selectFrom('audit_tasks')
      .selectAll()
      .where('id', '=', t.task.id)
      .executeTakeFirstOrThrow();
    expect(persisted).toMatchObject({
      provider_submission_ref: t.task.idempotency_key,
      provider_connection_id: t.connectionId,
      provider_credential_revision: context.revision,
      attempt_count: 0,
      provider_task_id: '',
    });
    const request = frozenSurfaceRequest(
      llmScraperSurface,
      context,
      persisted.provider_submission_ref,
    );
    expect(request).toMatchObject({
      location_code: 2840,
      request_settings: { priority: 2, force_web_search: true },
    });
    await updateConnection(
      db,
      t.workspaceId,
      t.userId,
      t.connectionId,
      updateConnectionInput.parse({ api_login: 'test@example.com', api_password: 'rotated' }),
      auditTestKey,
      runtime.providers,
    );
    await probeConnection(
      db,
      t.workspaceId,
      t.connectionId,
      auditTestKey,
      runtime.providers,
      async () => ({ status: 200, body: { status_code: 20000, tasks: [] } }),
    );
    await expect(
      loadExecutionContext(db, t.task, 'worker', runtime, auditTestKey, new Date()),
    ).rejects.toMatchObject({ code: 'connection_changed' });
  });
  it('holds new submissions while the account is paused, still retrieves a submitted task, and resumes on a passing test', async () => {
    const t = await seed(true);
    const load = (task = t.task) =>
      loadExecutionContext(db, task, t.task.lease_owner, runtime, auditTestKey, new Date());
    await db
      .updateTable('provider_connections')
      .set({
        paused_at: new Date(),
        pause_until: new Date(Date.now() + 3_600_000),
        pause_reason: 'provider_account',
      })
      .where('id', '=', t.connectionId)
      .execute();
    await expect(load()).rejects.toMatchObject({ code: 'provider_account_unavailable' });

    await db
      .updateTable('audit_tasks')
      .set({ provider_task_id: 'provider-task-1' })
      .where('id', '=', t.task.id)
      .execute();
    expect((await load({ ...t.task, provider_task_id: 'provider-task-1' }))?.connectionId).toBe(
      t.connectionId,
    );

    await db
      .updateTable('audit_tasks')
      .set({ provider_task_id: '' })
      .where('id', '=', t.task.id)
      .execute();
    await probeConnection(
      db,
      t.workspaceId,
      t.connectionId,
      auditTestKey,
      runtime.providers,
      async () => ({ status: 200, body: { status_code: 20000, tasks: [] } }),
    );
    expect((await load())?.connectionId).toBe(t.connectionId);
  });
  it('removes a connection that a finished Search Intelligence run used and keeps the run', async () => {
    const t = await auditTenant(db, fixtures);
    const runId = await searchIntelligenceRun(db, t);
    const run = () =>
      db
        .selectFrom('search_intelligence_runs')
        .select(['connection_id', 'account_identity'])
        .where('id', '=', runId)
        .executeTakeFirstOrThrow();
    const used = (await run()).connection_id!;
    await deleteConnection(db, t.workspaceId, t.userId, used);
    expect(
      await db.selectFrom('provider_connections').select('id').where('id', '=', used).execute(),
    ).toEqual([]);
    expect(await run()).toEqual({ connection_id: null, account_identity: 'account' });
  });
  it('refuses a scraper submission whose frozen request lost its scraper settings', async () => {
    const t = await seed(true);
    const { request_settings: _dropped, ...snapshot } = record(t.task.request_snapshot);
    await db
      .updateTable('audit_tasks')
      .set({ request_snapshot: JSON.stringify(snapshot) })
      .where('id', '=', t.task.id)
      .execute();
    const context = (await loadExecutionContext(
      db,
      t.task,
      'worker',
      runtime,
      auditTestKey,
      new Date(),
    ))!;
    expect(() => frozenSurfaceRequest(llmScraperSurface, context, 'submission-ref')).toThrow(
      'Frozen search request has no request_settings',
    );
  });
  it('refuses to commit a stale credential snapshot after a concurrent rotation', async () => {
    const t = await seed(true);
    const context = (await loadExecutionContext(
      db,
      t.task,
      'worker',
      runtime,
      auditTestKey,
      new Date(),
    ))!;
    await updateConnection(
      db,
      t.workspaceId,
      t.userId,
      t.connectionId,
      updateConnectionInput.parse({ api_login: 'test@example.com', api_password: 'rotated' }),
      auditTestKey,
      runtime.providers,
    );
    await expect(commitSubmissionIntent(db, context, t.task.lease_owner)).rejects.toMatchObject({
      code: 'connection_changed',
    });
    const task = await db
      .selectFrom('audit_tasks')
      .select('provider_submission_ref')
      .where('id', '=', t.task.id)
      .executeTakeFirstOrThrow();
    expect(task.provider_submission_ref).toBe('');
  });
  it('keeps a rate limit on one own key away from every other own key of the provider', async () => {
    const body = {
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'ok' }] }],
    };
    const own = () =>
      connectedContext({
        transport: 'xai',
        engine: 'grok',
        apiKey: `key-${randomUUID()}`,
        probeBody: body,
      });
    const [limited, other] = [(await own())!.capacity, (await own())!.capacity];
    expect((await acquireCapacity(db, limited, runtime)).acquired).toBe(true);
    await releaseCapacity(db, limited, runtime, { rateLimited: true, retryAfterSeconds: 60 });

    expect(await acquireCapacity(db, limited, runtime)).toMatchObject({
      acquired: false,
      code: 'capacity_rate_limited',
    });
    expect((await acquireCapacity(db, other, runtime)).acquired).toBe(true);
    await db
      .deleteFrom('provider_capacity_buckets')
      .where('account_pool_identity', 'in', [
        limited.accountPoolIdentity!,
        other.accountPoolIdentity!,
      ])
      .execute();
  });
});
