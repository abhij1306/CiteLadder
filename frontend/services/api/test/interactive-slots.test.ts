import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { createAgentBindings } from '../src/agent/bindings.ts';
import * as bindingsOwner from '../src/agent/bindings.ts';
import { budgetSchema } from '../src/agent/contracts.ts';
import { ModelCalls, type AgentModel } from '../src/agent/model-calls.ts';
import { auditRuntime } from '../src/audits/config.ts';
import { interactiveCapacity, interactiveDiscoveryCapacity } from '../src/config/execution.ts';
import { createDiscovery } from '../src/projects/discovery.ts';
import { discoveryCreate } from '../src/projects/discovery-inputs.ts';
import { createAudits } from '../src/audits/creation.ts';
import { auditInput } from '../src/audits/inputs.ts';
import {
  interactiveDiscoverySlots,
  interactiveSlots,
  type InteractiveSlot,
} from '../src/http/interactive-slots.ts';
import { AgentWorker } from '../src/workers/agent-worker.ts';
import { AgentFixtures, reply, scripted, modelAvailable } from './agent-support.ts';
import { auditTenant } from './audit-fixtures.ts';
import { TEST_SESSION_COOKIE, sessionToken, testConfig, testDatabase } from './support.ts';
import { agentTurnAcceptedSchema } from '@citeladder/contracts/agent';

describe('in-request work slots on one API instance', () => {
  const db = testDatabase(),
    fixtures = new AgentFixtures(db),
    config = testConfig(),
    app = createApp(config, db);
  afterAll(async () => {
    vi.restoreAllMocks();
    await fixtures.cleanup();
    await db.destroy();
  });
  async function agent(model: AgentModel) {
    const scope = await fixtures.scope(),
      bindings = await createAgentBindings(db, {});
    bindings.store.dependencies.admission = fixtures.store().dependencies.admission;
    bindings.runtime.deps.models = new ModelCalls(db, modelAvailable);
    bindings.runtime.deps.modelFor = () => model;
    bindings.models = bindings.runtime.deps.models;
    vi.spyOn(bindingsOwner, 'agentBindings').mockResolvedValue(bindings);
    const headers = {
      cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: scope.userId, ver: 0 })}`,
      'X-Workspace-Id': scope.workspaceId,
      'Content-Type': 'application/json',
    };
    const accepted = agentTurnAcceptedSchema.parse(
      await (
        await app.request(`/api/v1/projects/${scope.projectId}/agent/chats`, {
          method: 'POST',
          headers: { ...headers, 'Idempotency-Key': randomUUID() },
          body: JSON.stringify({ message: 'Explain our visibility' }),
        })
      ).json(),
    );
    const run = () =>
      app.request(`/api/v1/agent/chats/${accepted.chat_id}/runs/${accepted.run.id}/run`, {
        method: 'POST',
        headers: { ...headers, Accept: 'text/event-stream' },
      });
    return { scope, headers, runId: accepted.run.id, run };
  }
  function fill() {
    const held: InteractiveSlot[] = [];
    for (;;) {
      try {
        held.push(interactiveSlots.acquire({ workspaceId: randomUUID(), userId: randomUUID() }));
      } catch {
        return held;
      }
    }
  }
  function blocking(started: () => void): AgentModel {
    return {
      ...scripted([]),
      converse: (_request, signal) =>
        new Promise((_resolve, reject) => {
          started();
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    };
  }

  it('refuses a turn with 429 and Retry-After while the instance is full, then admits it', async () => {
    const turn = await agent(scripted([reply('Admitted answer')]));
    const held = fill();
    expect(held).toHaveLength(interactiveCapacity.slots);
    const refused = await turn.run();
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('15');
    expect((await fixtures.run(turn.runId)).status).toBe('queued');
    held.pop()?.release();
    const admitted = await turn.run();
    expect(admitted.status).toBe(200);
    expect(await admitted.text()).toContain('"type":"done"');
    expect(await fixtures.run(turn.runId)).toMatchObject({ status: 'succeeded' });
    for (const slot of held) slot.release();
  });

  it('leaves a slot for other workspaces when one workspace or account asks for them all', async () => {
    const turn = await agent(scripted([reply('Admitted answer')]));
    const share = interactiveCapacity.slotsPerHolder;
    const byWorkspace = Array.from({ length: share }, () =>
      interactiveSlots.acquire({ workspaceId: turn.scope.workspaceId, userId: randomUUID() }),
    );
    const refused = await turn.run();
    expect([refused.status, refused.headers.get('retry-after')]).toEqual([429, '15']);
    const other = { workspaceId: randomUUID(), userId: randomUUID() };
    interactiveSlots.acquire(other).release();
    for (const slot of byWorkspace) slot.release();

    const byAccount = Array.from({ length: share }, () =>
      interactiveSlots.acquire({ workspaceId: randomUUID(), userId: turn.scope.userId }),
    );
    expect((await turn.run()).status).toBe(429);
    interactiveSlots.acquire(other).release();
    for (const slot of byAccount) slot.release();
    const admitted = await turn.run();
    expect(admitted.status).toBe(200);
    expect(await admitted.text()).toContain('"type":"done"');
  });

  it('keeps room for a third workspace once two hold as much as they may', () => {
    const [first, second, third] = [0, 1, 2].map(() => ({
      workspaceId: randomUUID(),
      userId: randomUUID(),
    }));
    const taken = (holder: typeof first) => {
      const slots: InteractiveSlot[] = [];
      for (;;) {
        const slot = interactiveSlots.tryAcquire(holder!);
        if (!slot) return slots;
        slots.push(slot);
      }
    };
    const held = [first, second, third].map(taken);
    expect(held.map((slots) => slots.length)).toEqual([3, 1, 1]);
    for (const slot of held.flat()) slot.release();
  });

  it('keeps a turn queued past the unclaimed limit while its client asks, then runs it', async () => {
    const turn = await agent(scripted([reply('Answer after the wait')]));
    const { workspaceId, userId } = turn.scope;
    const held = Array.from({ length: interactiveCapacity.slotsPerHolder }, () =>
      interactiveSlots.acquire({ workspaceId, userId }),
    );
    const worker = new AgentWorker(db, await createAgentBindings(db, {}), workspaceId);
    for (let round = 0; round < 3; round += 1) {
      await db // NOSONAR
        .updateTable('agent_runs')
        .set({ available_at: new Date(Date.now() - 600_000) })
        .where('id', '=', turn.runId)
        .execute();
      expect((await turn.run()).status).toBe(429); // NOSONAR
      expect(await worker.runOnce()).toBe(0); // NOSONAR
    }
    expect((await fixtures.run(turn.runId)).status).toBe('queued');
    held.pop()?.release();
    const admitted = await turn.run();
    expect(await admitted.text()).toContain('"type":"done"');
    expect(await fixtures.run(turn.runId)).toMatchObject({ status: 'succeeded' });
    for (const slot of held) slot.release();
  });

  it('stops keeping a waiting turn once it has waited its maximum', async () => {
    const turn = await agent(scripted([reply('Too late')]));
    const { workspaceId, userId } = turn.scope;
    const held = Array.from({ length: interactiveCapacity.slotsPerHolder }, () =>
      interactiveSlots.acquire({ workspaceId, userId }),
    );
    const waitedSince = async (seconds: number) => {
      await db
        .updateTable('agent_runs')
        .set({
          created_at: new Date(Date.now() - seconds * 1000),
          available_at: new Date(Date.now() - 600_000),
        })
        .where('id', '=', turn.runId)
        .execute();
      return (await turn.run()).status;
    };
    const worker = new AgentWorker(db, await createAgentBindings(db, {}), workspaceId);
    expect(await waitedSince(3540)).toBe(429);
    expect(await worker.runOnce()).toBe(0);
    expect(await waitedSince(3660)).toBe(200);
    await worker.runOnce();
    expect((await fixtures.run(turn.runId)).status).toBe('failed');
    for (const slot of held) slot.release();
  });

  it('answers at once, without a slot, for a turn that is no longer waiting', async () => {
    const turn = await agent(scripted([reply('Answer')]));
    await (await turn.run()).text();
    const held = fill();
    const response = await turn.run();
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"status":"succeeded"');
    for (const slot of held) slot.release();
  });

  it('refuses an interactive audit drive while the instance is full and keeps the audit queued', async () => {
    const tenant = await auditTenant(db, fixtures);
    const [auditId] = await createAudits(
      db,
      tenant.workspaceId,
      auditInput.parse({
        project_id: tenant.projectId,
        prompt_set_id: tenant.setId,
        engines: ['chatgpt'],
      }),
      {},
      auditRuntime({}),
    );
    const held = fill();
    const response = await app.request(`/api/v1/audits/${auditId}/run`, {
      method: 'POST',
      headers: {
        cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: tenant.userId, ver: 0 })}`,
        'x-workspace-id': tenant.workspaceId,
      },
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('15');
    const audit = await db
      .selectFrom('audits')
      .select('status')
      .where('id', '=', auditId!)
      .executeTakeFirstOrThrow();
    expect(audit.status).toBe('queued');
    for (const slot of held) slot.release();
  });

  it('leaves brand research queued for the runner while every discovery slot is taken', async () => {
    const { workspaceId, headers } = await agent(scripted([])).then((turn) => ({
      workspaceId: turn.scope.workspaceId,
      headers: turn.headers,
    }));
    const input = discoveryCreate.parse({
      brand_name: 'Acme',
      website_url: 'acme.com',
      primary_market: 'US',
    });
    const row = await createDiscovery(db, workspaceId, input, randomUUID());
    const held = Array.from({ length: interactiveDiscoveryCapacity.slots }, () =>
      interactiveDiscoverySlots.acquire({ workspaceId: randomUUID(), userId: randomUUID() }),
    );
    const response = await app.request(`/api/v1/brand-discoveries/${row.id}/run`, {
      method: 'POST',
      headers,
    });
    for (const slot of held) slot.release();
    expect([response.status, await response.json()]).toMatchObject([200, { status: 'queued' }]);
    const task = await db
      .selectFrom('brand_discovery_tasks')
      .select(['status', 'attempt_count', 'lease_owner'])
      .where('discovery_id', '=', row.id)
      .executeTakeFirstOrThrow();
    expect(task).toEqual({ status: 'queued', attempt_count: 0, lease_owner: null });
  });

  it('ends a turn at the time limit frozen in its budget, not the live setting', async () => {
    const turn = await agent(blocking(() => {}));
    const run = await fixtures.run(turn.runId);
    await db
      .updateTable('agent_runs')
      .set({ budget: { ...budgetSchema.parse(run.budget), turn_timeout_seconds: 0.3 } })
      .where('id', '=', turn.runId)
      .execute();
    const response = await turn.run();
    expect(await response.text()).toContain('"type":"done"');
    expect(await fixtures.run(turn.runId)).toMatchObject({
      status: 'failed',
      error_code: 'turn_timeout',
    });
  });

  it('stops open turns on shutdown so they settle as interrupted, and admits nothing after', async () => {
    let started!: () => void;
    const calling = new Promise<void>((resolve) => {
      started = resolve;
    });
    const turn = await agent(blocking(() => started()));
    const response = await turn.run();
    await calling;
    expect(await interactiveSlots.drain(5000)).toBe(true);
    expect(await fixtures.run(turn.runId)).toMatchObject({
      status: 'failed',
      error_code: 'interrupted',
    });
    expect(await response.text()).toContain('"type":"done"');
    const late = await agent(scripted([reply()]));
    expect((await late.run()).status).toBe(429);
  });
});
