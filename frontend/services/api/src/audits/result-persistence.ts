import { randomUUID } from 'node:crypto';
import { sql, type Selectable } from 'kysely';
import type { Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import type { Audits } from '../generated/db-schema.ts';
import { normalizedUsage, type Answer } from '../answer-engines/contracts.ts';
import { UnusableAnswer } from '../answer-engines/unusable-answer.ts';
import { ProviderError } from '../providers/errors.ts';
import { jittered } from '../providers/retry.ts';
import type { Engine, ProviderTransport } from '../providers/config.ts';
import { ownedAuditTask, parkAuditTask, type AuditTask } from '../queue/audit-queue.ts';
import { appendCostProjection } from './costs.ts';
import { auditPolicy, type AuditRuntime } from './config.ts';
import { auditEvent } from './state.ts';
import { attemptCost, submissionUsage, type AttemptUsage } from './attempt-usage.ts';
import { isSearchResultsPage } from '../analysis/domains.ts';

export type ExecutionResult = Omit<Answer, 'logical_engine' | 'transport_provider'> & {
  logical_engine: Engine;
  transport_provider: ProviderTransport;
};
export type DeriveExecution = (
  db: Database,
  task: AuditTask,
  audit: Selectable<Audits>,
  artifactId: string,
) => Promise<void>;

export async function appendProviderAttempt(
  db: Database,
  task: AuditTask,
  at: Date,
  facts: {
    id?: string;
    artifactId?: string;
    error?: ProviderError;
    latencyMs?: number | null;
    usage?: AttemptUsage;
  },
) {
  const count = await db
    .selectFrom('provider_attempts')
    .select(sql<string>`count(*)`.as('count'))
    .where('audit_id', '=', task.audit_id)
    .where('task_id', '=', task.id)
    .executeTakeFirstOrThrow();
  return db
    .insertInto('provider_attempts')
    .values({
      id: facts.id ?? randomUUID(),
      workspace_id: task.workspace_id,
      audit_id: task.audit_id,
      task_id: task.id,
      attempt_number: Number(count.count) + 1,
      logical_engine: task.logical_engine,
      transport_provider: task.transport_provider,
      transport_model: task.transport_model,
      status: facts.error ? 'failed' : 'succeeded',
      error_code: facts.error?.code ?? '',
      error_detail: facts.error ? `Provider execution failed: ${facts.error.code}` : '',
      artifact_id: facts.artifactId ?? null,
      latency_ms: facts.latencyMs ?? null,
      usage: jsonOrNull(facts.usage ?? null),
      cost_microusd: facts.usage ? attemptCost(task, facts.usage) : null,
      created_at: at,
    })
    .onConflict((conflict) => conflict.column('id').doNothing())
    .execute();
}

export function retryDelay(runtime: AuditRuntime, attempt: number, retryAfter?: number) {
  const settings = runtime.audits;
  const wait =
    retryAfter !== undefined && Number.isFinite(retryAfter)
      ? Math.max(0, retryAfter)
      : settings.retry_base_delay_seconds * 2 ** attempt;
  return Math.min(wait, settings.retry_max_delay_seconds) + jittered(settings.retry_jitter_seconds);
}

/** Artifact, analysis, attempts, cost, event and terminal queue state share one commit. */
const withoutSearchPages = <T extends { url: string }>(sources: T[]) =>
  sources.filter((source) => !isSearchResultsPage(source.url));

export function persistExecutionSuccess(
  db: Database,
  claimed: AuditTask,
  owner: string,
  result: ExecutionResult,
  derive: DeriveExecution,
  options: { surface?: boolean; at?: Date; callId?: string } = {},
) {
  const { at = new Date(), callId = randomUUID() } = options;
  if (
    result.logical_engine !== claimed.logical_engine ||
    result.transport_provider !== claimed.transport_provider ||
    result.transport_model !== claimed.transport_model
  )
    throw new Error('Execution route mismatch');
  return db.transaction().execute(async (trx) => {
    const locked = await ownedAuditTask(trx, claimed, owner);
    if (!locked) {
      if (!options.surface)
        await recordDiscardedCall(trx, claimed, {
          id: callId,
          usage: normalizedUsage(result.normalized_usage),
          at,
        });
      return null;
    }
    const artifactId = randomUUID();
    const previous = record(locked.task.provider_metadata);
    const reported = previous.provider_submission_cost_microusd;
    const usage = {
      ...normalizedUsage(result.normalized_usage),
      ...(options.surface && typeof reported === 'number'
        ? { provider_cost_microusd: reported }
        : {}),
    };
    const { raw_body: rawBody, ...metadata } = { ...previous, ...result.provider_metadata };
    const artifact = {
      id: artifactId,
      workspace_id: claimed.workspace_id,
      audit_id: claimed.audit_id,
      task_id: claimed.id,
      logical_engine: result.logical_engine,
      transport_provider: result.transport_provider,
      transport_model: result.transport_model,
      answer_text: result.answer_text,
      search_used: result.search_used,
      search_events: JSON.stringify(result.search_events),
      citations: JSON.stringify(withoutSearchPages(result.citations)),
      retrieved_sources:
        result.retrieved_sources === null
          ? null
          : JSON.stringify(withoutSearchPages(result.retrieved_sources)),
      provider_metadata: JSON.stringify({ ...metadata, raw_body: rawBody }),
      usage: JSON.stringify(usage),
      finish_reason: result.finish_reason,
      raw_finish_reason: result.raw_finish_reason,
      latency_ms: result.latency_ms,
      created_at: at,
    };
    await trx.insertInto('raw_response_artifacts').values(artifact).execute();
    const task = await trx
      .updateTable('audit_tasks')
      .set({
        status: 'succeeded',
        attempt_count: locked.task.attempt_count + (options.surface ? 0 : 1),
        answer_text: result.answer_text,
        search_used: result.search_used,
        search_events: artifact.search_events,
        citations: artifact.citations,
        provider_metadata: JSON.stringify(metadata),
        finish_reason: result.finish_reason,
        raw_finish_reason: result.raw_finish_reason,
        latency_ms: result.latency_ms,
        result_artifact_id: artifactId,
        error_code: '',
        error_detail: '',
        lease_owner: null,
        lease_expires_at: null,
        heartbeat_at: null,
        completed_at: at,
        updated_at: at,
      })
      .where('id', '=', claimed.id)
      .where('workspace_id', '=', claimed.workspace_id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await appendProviderAttempt(trx, task, at, { artifactId, latencyMs: result.latency_ms });
    await derive(trx, task, locked.audit, artifactId);
    await appendCostProjection(trx, task.workspace_id, artifactId);
    await auditEvent(
      trx,
      { workspaceId: task.workspace_id, auditId: task.audit_id },
      auditPolicy.constants.event_task_succeeded,
      'task succeeded',
      { task_id: task.id },
      at,
    );
    return artifactId;
  });
}

async function insertFailureArtifact(
  db: Database,
  task: AuditTask,
  artifact: { id: string; metadata: Record<string, unknown>; at: Date },
) {
  await db
    .insertInto('raw_response_artifacts')
    .values({
      id: artifact.id,
      workspace_id: task.workspace_id,
      audit_id: task.audit_id,
      task_id: task.id,
      logical_engine: task.logical_engine,
      transport_provider: task.transport_provider,
      transport_model: task.transport_model,
      answer_text: '',
      search_used: false,
      search_events: null,
      citations: null,
      finish_reason: 'unknown',
      raw_finish_reason: '',
      latency_ms: null,
      provider_metadata: JSON.stringify(artifact.metadata),
      usage: jsonOrNull(submissionUsage(artifact.metadata)),
      created_at: artifact.at,
    })
    .execute();
}

const jsonOrNull = (value: AttemptUsage | null) => value && JSON.stringify(value);

export async function recordCancelledSubmission(db: Database, task: AuditTask, at: Date) {
  const usage = submissionUsage(task.provider_metadata);
  if (!usage || task.result_artifact_id) return;
  await appendProviderAttempt(db, task, at, { error: new ProviderError('cancelled'), usage });
}

export async function recordDiscardedCall(
  db: Database,
  claimed: AuditTask,
  call: { id?: string; usage: AttemptUsage; at: Date },
) {
  const audit = await db
    .selectFrom('audits')
    .select('id')
    .where('id', '=', claimed.audit_id)
    .where('workspace_id', '=', claimed.workspace_id)
    .forNoKeyUpdate()
    .executeTakeFirst();
  const task =
    audit &&
    (await db
      .selectFrom('audit_tasks')
      .selectAll()
      .where('id', '=', claimed.id)
      .where('audit_id', '=', audit.id)
      .where('workspace_id', '=', claimed.workspace_id)
      .executeTakeFirst());
  if (task?.status !== 'cancelled') return;
  const submitted = 'provider_cost_microusd' in call.usage;
  if (submitted && submissionUsage(task.provider_metadata)) return;
  await appendProviderAttempt(db, task, call.at, {
    error: new ProviderError('result_discarded'),
    ...(call.id ? { id: call.id } : {}),
    usage: call.usage,
  });
}

type FailurePlan = {
  spendsAttempt: boolean;
  mayRetry: boolean;
  recordsAttempt: boolean;
  artifact: { outcome: string; when: 'always' | 'charged' } | null;
  evidence: ((db: Database, task: AuditTask) => Promise<void>) | null;
  at: Date;
};
async function markTaskFailed(db: Database, task: AuditTask, at: Date) {
  await db
    .updateTable('audit_tasks')
    .set({
      status: 'failed',
      lease_owner: null,
      lease_expires_at: null,
      heartbeat_at: null,
      completed_at: at,
    })
    .where('id', '=', task.id)
    .where('workspace_id', '=', task.workspace_id)
    .execute();
}
export function persistAnswerFailure(
  db: Database,
  claimed: AuditTask,
  owner: string,
  error: ProviderError,
  runtime: AuditRuntime,
  options: { called: boolean; at?: Date },
) {
  return persistFailure(db, claimed, owner, error, runtime, {
    spendsAttempt: options.called,
    mayRetry: options.called,
    recordsAttempt: options.called,
    artifact: null,
    evidence: null,
    at: options.at ?? new Date(),
  });
}

export type SurfaceFailureRecord =
  | { kind: 'failure_artifact'; outcome: string }
  | { kind: 'observation'; append: (db: Database, task: AuditTask) => Promise<void> };
export function persistSurfaceFailure(
  db: Database,
  claimed: AuditTask,
  owner: string,
  error: ProviderError,
  runtime: AuditRuntime,
  options: {
    exchange: 'none' | 'unpaid' | 'paid';
    record: SurfaceFailureRecord;
    at?: Date;
  },
) {
  const { record: evidence } = options;
  return persistFailure(db, claimed, owner, error, runtime, {
    spendsAttempt: options.exchange === 'paid',
    mayRetry: false,
    recordsAttempt: options.exchange !== 'none',
    artifact:
      evidence.kind === 'failure_artifact'
        ? { outcome: evidence.outcome, when: 'always' }
        : { outcome: error.code, when: 'charged' },
    evidence: evidence.kind === 'observation' ? evidence.append : null,
    at: options.at ?? new Date(),
  });
}

function persistFailure(
  db: Database,
  claimed: AuditTask,
  owner: string,
  error: ProviderError,
  runtime: AuditRuntime,
  plan: FailurePlan,
) {
  return db.transaction().execute(async (trx) => {
    const locked = await ownedAuditTask(trx, claimed, owner);
    if (!locked) {
      if (error instanceof UnusableAnswer)
        await recordDiscardedCall(trx, claimed, {
          id: error.callId,
          usage: normalizedUsage(error.reply.normalized_usage),
          at: plan.at,
        });
      return null;
    }
    const attempt = locked.task.attempt_count + (plan.spendsAttempt ? 1 : 0);
    const retry = plan.mayRetry && error.retryable && attempt < locked.task.max_attempts;
    const failure = { error, attempt, retry };
    const task = await recordFailedAttempt(trx, claimed, locked.task, failure, plan);
    await plan.evidence?.(trx, task);
    await settleFailedTask(trx, task, failure, runtime, plan);
    return { retry, attempt };
  });
}
type Failure = { error: ProviderError; attempt: number; retry: boolean };
function artifactOutcome(plan: FailurePlan, current: AuditTask) {
  if (!plan.artifact) return null;
  if (plan.artifact.when === 'always') return plan.artifact.outcome;
  return submissionUsage(current.provider_metadata) ? plan.artifact.outcome : null;
}
async function recordFailedAttempt(
  trx: Database,
  claimed: AuditTask,
  current: AuditTask,
  { error, attempt }: Failure,
  plan: FailurePlan,
) {
  const at = plan.at;
  const paid = error instanceof UnusableAnswer ? error : null;
  const outcome = artifactOutcome(plan, current);
  const failureArtifactId = outcome ? randomUUID() : null;
  const metadata = {
    ...record(current.provider_metadata),
    ...(outcome ? { failure_outcome: outcome, raw_response: {} } : {}),
  };
  if (failureArtifactId)
    await insertFailureArtifact(trx, current, { id: failureArtifactId, metadata, at });
  const task = await trx
    .updateTable('audit_tasks')
    .set({
      attempt_count: attempt,
      error_code: error.code,
      error_detail: `Provider execution failed: ${error.code}`,
      updated_at: at,
      ...(failureArtifactId
        ? { result_artifact_id: failureArtifactId, provider_metadata: JSON.stringify(metadata) }
        : {}),
    })
    .where('id', '=', claimed.id)
    .where('workspace_id', '=', claimed.workspace_id)
    .returningAll()
    .executeTakeFirstOrThrow();
  if (plan.recordsAttempt)
    await appendProviderAttempt(trx, task, at, {
      error,
      ...(failureArtifactId ? { artifactId: failureArtifactId } : {}),
      ...(paid
        ? {
            id: paid.callId,
            usage: normalizedUsage(paid.reply.normalized_usage),
            latencyMs: paid.reply.latency_ms,
          }
        : {}),
    });
  if (failureArtifactId) await appendCostProjection(trx, task.workspace_id, failureArtifactId);
  return task;
}
/** Pauses a failed credential, then parks for retry or terminalizes. */
async function settleFailedTask(
  trx: Database,
  task: AuditTask,
  { error, attempt, retry }: Failure,
  runtime: AuditRuntime,
  { at }: FailurePlan,
) {
  if (retry)
    await parkAuditTask(
      trx,
      task,
      'retry_wait',
      new Date(at.getTime() + retryDelay(runtime, attempt, error.retryAfterSeconds) * 1000),
      at,
    );
  else await markTaskFailed(trx, task, at);
  await auditEvent(
    trx,
    { workspaceId: task.workspace_id, auditId: task.audit_id },
    retry ? auditPolicy.constants.event_task_retry : auditPolicy.constants.event_task_failed,
    retry ? 'task retry' : 'task failed',
    { task_id: task.id, error_code: error.code },
    at,
  );
}
