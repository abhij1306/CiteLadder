import { randomUUID } from 'node:crypto';
import { inTransaction, type Database } from '../db/database.ts';
import { ApiError, notFound } from '../errors.ts';
import { scraperConfiguration, searchPolicy } from '../search-surfaces/dataforseo.ts';
import { surfaceKindOf, type Engine } from '../providers/config.ts';
import { auditSlots, commerceFreeze, prepareAudit } from './freeze.ts';
import { lockAuditEnqueue, reserveAuditCapacity, type FrozenAudit } from './admission.ts';
import { auditEvent, transitionAudit } from './state.ts';
import { auditPolicy, auditRuntime, type AuditRuntime } from './config.ts';
import { auditInput, type AuditInput } from './inputs.ts';
import { flagCommonWords } from '../analysis/common-words.ts';
import { resolveMarkets, type Market } from '../projects/markets.ts';
import { rankSearch } from '../rank-tracking/prompts.ts';

export type AuditLaunch = {
  trigger?: string;
  scheduleId?: string;
  scheduledFor?: Date;
};
type AuditScope = { workspaceId: string; projectId: string };

export async function createAudits(
  db: Database,
  workspaceId: string,
  request: AuditInput,
  launch: AuditLaunch = {},
  runtime: AuditRuntime = auditRuntime(),
  at = new Date(),
) {
  await flagCommonWords(db, { workspaceId, projectId: auditInput.parse(request).project_id });
  return inTransaction(db, (trx) =>
    createAuditsInTransaction(trx, workspaceId, request, launch, runtime, at),
  );
}

export async function createAuditsInTransaction(
  trx: Database,
  workspaceId: string,
  request: AuditInput,
  launch: AuditLaunch,
  runtime: AuditRuntime,
  at: Date,
): Promise<[string, ...string[]]> {
  const input = auditInput.parse(request);
  const project = await trx
    .selectFrom('projects')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', input.project_id)
    .where('deletion_requested_at', 'is', null)
    .forKeyShare()
    .executeTakeFirst();
  if (!project) throw notFound('Project');
  const [first, ...rest] = await resolveMarkets(
    trx,
    { workspaceId, projectId: input.project_id },
    input.market_ids,
  );
  if (!first) throw new ApiError(400, 'Select at least one market');
  const launchId = randomUUID();
  const commerceFor = commerceFreeze(trx, { workspaceId, projectId: input.project_id });
  const create = (market: Market) =>
    createMarketAudit(
      trx,
      workspaceId,
      input,
      { market, launchId, commerceFor },
      launch,
      runtime,
      at,
    );
  const ids: [string, ...string[]] = [await create(first)];
  for (const market of rest) ids.push(await create(market)); // NOSONAR
  return ids;
}

/** A shell that commits only the complete frozen plan and queue. */
async function createMarketAudit(
  trx: Database,
  workspaceId: string,
  input: AuditInput,
  measured: {
    market: Market;
    launchId: string;
    commerceFor: ReturnType<typeof commerceFreeze>;
  },
  launch: AuditLaunch,
  runtime: AuditRuntime,
  at: Date,
) {
  const trigger = (launch.trigger ?? 'manual').trim().toLowerCase();
  await lockAuditEnqueue(trx, workspaceId);
  if (launch.scheduleId) {
    if (!launch.scheduledFor || trigger !== 'scheduled')
      throw new ApiError(400, 'Scheduled launch requires its occurrence');
    const schedule = await trx
      .selectFrom('audit_schedules')
      .select('id')
      .where('id', '=', launch.scheduleId)
      .where('workspace_id', '=', workspaceId)
      .where('project_id', '=', input.project_id)
      .executeTakeFirst();
    if (!schedule) throw notFound('Audit schedule');
    const prior = await trx
      .selectFrom('audits')
      .select('id')
      .where('workspace_id', '=', workspaceId)
      .where('project_id', '=', input.project_id)
      .where('schedule_id', '=', launch.scheduleId)
      .where('scheduled_for', '=', launch.scheduledFor)
      .where('market_id', 'is not distinct from', measured.market.id)
      .executeTakeFirst();
    if (prior) return prior.id;
  } else if (launch.scheduledFor)
    throw new ApiError(400, 'Scheduled occurrence requires its schedule');
  const plan = await prepareAudit(
    trx,
    workspaceId,
    input,
    runtime.audits,
    runtime.providers,
    trigger,
    {
      search: runtime.search,
      at,
      selected: measured.market,
      commerceFor: measured.commerceFor,
    },
  );
  const slots = auditSlots(
    plan.prompts.length,
    plan.routes.map((route) => route.logical_engine),
    plan.repetitions,
    plan.seed,
  );
  await reserveAuditCapacity(trx, workspaceId, slots.length, measured.launchId, runtime, at);
  const id = randomUUID();
  await trx
    .insertInto('audits')
    .values({
      id,
      workspace_id: workspaceId,
      project_id: input.project_id,
      schedule_id: launch.scheduleId ?? null,
      scheduled_for: launch.scheduledFor ?? null,
      status: 'draft',
      trigger,
      benchmark_mode: plan.mode,
      audit_scope: input.audit_scope,
      system_instruction: plan.systemInstruction,
      repetitions: plan.repetitions,
      random_seed: plan.seed,
      configuration: JSON.stringify(plan.configuration),
      requested_count: slots.length,
      completed_count: 0,
      failed_count: 0,
      error_message: '',
      created_at: at,
      updated_at: at,
      started_at: null,
      completed_at: null,
      analyzer_version: '',
      summary: null,
      parent_audit_id: null,
      repair_key: null,
      market_id: measured.market.id,
      launch_id: measured.launchId,
    })
    .execute();
  const snapshots = await persistSnapshots(trx, { workspaceId, auditId: id }, plan, at);
  const provenance = await persistTasks({
    db: trx,
    scope: { workspaceId, projectId: input.project_id },
    auditId: id,
    plan,
    slots,
    snapshots,
    at,
  });
  await trx
    .updateTable('audits')
    .set({ configuration: configurationText(plan, provenance) })
    .where('id', '=', id)
    .where('workspace_id', '=', workspaceId)
    .execute();
  await transitionAudit(trx, workspaceId, id, 'validating', at, 'audit validating');
  await transitionAudit(trx, workspaceId, id, 'queued', at, 'audit queued');
  await auditEvent(
    trx,
    { workspaceId, auditId: id },
    auditPolicy.constants.event_audit_created,
    'audit created',
    { requested_count: slots.length, engines: plan.configuration.engines },
    at,
  );
  await auditEvent(
    trx,
    { workspaceId, auditId: id },
    auditPolicy.constants.event_audit_queued,
    'audit queued',
    { task_count: slots.length },
    at,
  );
  return id;
}

function configurationText(plan: FrozenAudit, provenance: Record<string, unknown>) {
  const settings = JSON.stringify({ ...plan.configuration, ...provenance });
  return plan.commerceMeasurement === null
    ? settings
    : `${settings.slice(0, -1)},"commerce_measurement":${plan.commerceMeasurement}}`;
}

async function persistSnapshots(
  db: Database,
  { workspaceId, auditId }: { workspaceId: string; auditId: string },
  plan: FrozenAudit,
  at: Date,
) {
  const prompts = plan.prompts.map((prompt, index) => ({
    id: randomUUID(),
    workspace_id: workspaceId,
    audit_id: auditId,
    prompt_id: prompt.id,
    prompt_index: index,
    text: prompt.text,
    theme: prompt.theme,
    topic_id: prompt.topic_name === null ? null : prompt.topic_id,
    topic_name: prompt.topic_name,
    intent: prompt.intent,
    persona: prompt.persona?.trim() || null,
    buyer_stage: prompt.buyer_stage,
    prompt_intent: prompt.prompt_intent,
    cohort: prompt.cohort,
    generation_evidence: JSON.stringify(prompt.generation_evidence),
    created_at: at,
  }));
  const engines = plan.routes.map((route) => ({
    id: randomUUID(),
    workspace_id: workspaceId,
    audit_id: auditId,
    ...route,
    created_at: at,
  }));
  await db.insertInto('audit_prompt_snapshots').values(prompts).execute();
  await db.insertInto('audit_engine_snapshots').values(engines).execute();
  return { prompts, engines: new Map(engines.map((row) => [row.logical_engine, row])) };
}
function frozenSearch(plan: FrozenAudit, engine: Engine, prompt: FrozenAudit['prompts'][number]) {
  const kind = surfaceKindOf(engine);
  if (kind !== 'search_ai' && kind !== 'llm_scraper') return null;
  const scraper = kind === 'llm_scraper';
  return {
    timeout_seconds: plan.searchTimeoutSeconds,
    location_code: plan.project.serp_location_code,
    language_code: plan.project.serp_language_code || searchPolicy.constants.default_language_code,
    device: plan.project.serp_device || searchPolicy.constants.default_device,
    ...(scraper
      ? {
          ...scraperConfiguration(engine),
          recovery_deadline_hours: plan.recoveryDeadlineHours,
        }
      : rankSearch(prompt)),
  };
}
async function persistTasks(options: {
  db: Database;
  scope: AuditScope;
  auditId: string;
  plan: FrozenAudit;
  at: Date;
  slots: ReturnType<typeof auditSlots>;
  snapshots: Awaited<ReturnType<typeof persistSnapshots>>;
}) {
  const { db, scope, auditId, plan, slots, snapshots, at } = options;
  const taskCredentials: Record<string, unknown> = {};
  const engineRoutes = { ...plan.configuration.engine_routes };
  const inserted = slots.map((slot) => ({
    taskId: randomUUID(),
    slot,
    route: plan.routes.find((row) => row.logical_engine === slot.engine)!,
    engine: snapshots.engines.get(slot.engine)!,
  }));
  if (inserted.length)
    await db
      .insertInto('audit_tasks')
      .values(
        inserted.map(({ taskId, slot, route, engine }, position) => {
          const prompt = snapshots.prompts[slot.prompt]!,
            frozen = plan.prompts[slot.prompt]!;
          return {
            id: taskId,
            workspace_id: scope.workspaceId,
            project_id: scope.projectId,
            audit_id: auditId,
            prompt_snapshot_id: prompt.id,
            engine_snapshot_id: engine.id,
            prompt_index: slot.prompt,
            repetition: slot.repetition,
            randomized_position: position,
            logical_engine: slot.engine,
            transport_provider: route.transport_provider,
            transport_model: route.transport_model,
            prompt_text: frozen.text,
            idempotency_key: `${auditId}:${slot.prompt}:${slot.repetition}:${slot.engine}`,
            max_attempts: plan.measurement.max_attempts,
            status: 'pending_reservation',
            available_at: at,
            priority: 0,
            attempt_count: 0,
            completed_at: null,
            lease_owner: null,
            lease_expires_at: null,
            heartbeat_at: null,
            answer_text: '',
            error_code: '',
            error_detail: '',
            latency_ms: null,
            provider_metadata: null,
            search_used: false,
            search_events: null,
            citations: null,
            request_snapshot: JSON.stringify({
              ...frozenSearch(plan, slot.engine, frozen),
              original_prompt_id: frozen.id,
            }),
            provider_route_snapshot: null,
            provider_submission_ref: '',
            provider_task_id: '',
            provider_task_submitted_at: null,
            provider_poll_count: 0,
            provider_connection_id: null,
            provider_credential_revision: null,
            finish_reason: 'unknown',
            raw_finish_reason: null,
            result_artifact_id: null,
            score: null,
            source_task_id: null,
            created_at: at,
            updated_at: at,
          };
        }),
      )
      .execute();
  const engineBindings = new Map<string, ReturnType<typeof bindTask>>();
  for (const { taskId, slot, route, engine } of inserted) {
    const binding = bindTask(plan, route);
    await db // NOSONAR
      .updateTable('audit_tasks')
      .set({ status: 'queued', provider_route_snapshot: JSON.stringify(binding) })
      .where('workspace_id', '=', scope.workspaceId)
      .where('id', '=', taskId)
      .execute();
    engineBindings.set(engine.id, binding);
    taskCredentials[taskId] = {
      credential_source: binding.credential_source,
      connection_id: binding.connection_id,
    };
    engineRoutes[slot.engine] = {
      ...route,
      ...auditPolicy.route_policies[slot.engine],
      connection_id: binding.connection_id,
      base_url: binding.base_url,
    };
  }
  for (const [engineId, binding] of engineBindings)
    await db // NOSONAR
      .updateTable('audit_engine_snapshots')
      .set({ connection_id: binding.connection_id, base_url: binding.base_url })
      .where('id', '=', engineId)
      .where('audit_id', '=', auditId)
      .execute();
  return { engine_routes: engineRoutes, task_credentials: taskCredentials };
}

/** The task's frozen provider route: the workspace's own connection for its engine. */
function bindTask(plan: FrozenAudit, route: FrozenAudit['routes'][number]) {
  return {
    ...route,
    credential_source: 'byok',
    reservation_id: null,
    ...auditPolicy.route_policies[route.logical_engine],
    ...plan.measurement,
  };
}
