import { sql, type Selectable } from 'kysely';
import type { Database } from '../db/database.ts';
import type { SearchIntelligenceCalls, SearchIntelligenceRuns } from '../generated/db-schema.ts';
import type { AcquisitionState } from './acquisition-state.ts';

type Scope = Pick<AcquisitionState, 'task' | 'projectId' | 'runId'>;

const RUN_STATE = [
  'id',
  'workspace_id',
  'project_id',
  'actor_user_id',
  'connection_id',
  'connection_revision',
  'account_identity',
  'credential_source',
  'pricing_version',
  'status',
  'error_code',
  'confirmed_at',
  'estimated_cost_usd',
  'provider_reported_cost_usd',
  'completed_calls',
  'received_rows',
  'uncertain_calls',
] as const satisfies readonly (keyof SearchIntelligenceRuns)[];
const CALL_STATE = [
  'id',
  'workspace_id',
  'project_id',
  'run_id',
  'dataset_id',
  'request_key',
  'sequence',
  'status',
  'endpoint',
  'sanitized_request',
  'response_sha256',
  'provider_reported_cost_usd',
  'error_code',
  'dispatched_at',
] as const satisfies readonly (keyof SearchIntelligenceCalls)[];
export const answered = sql<boolean>`sanitized_response is not null`;
export const callState = [...CALL_STATE, answered.as('answered')] as const;

export type RunState = Pick<Selectable<SearchIntelligenceRuns>, (typeof RUN_STATE)[number]>;
export type CallState = Pick<Selectable<SearchIntelligenceCalls>, (typeof CALL_STATE)[number]> & {
  answered: boolean;
};

export function runQuery(db: Database, scope: Scope) {
  return db
    .selectFrom('search_intelligence_runs')
    .select(RUN_STATE)
    .where('workspace_id', '=', scope.task.workspace_id)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', scope.runId);
}
export function callsQuery(db: Database, scope: Scope) {
  return db
    .selectFrom('search_intelligence_calls')
    .select(callState)
    .where('workspace_id', '=', scope.task.workspace_id)
    .where('project_id', '=', scope.projectId)
    .where('run_id', '=', scope.runId);
}
export function ownedTask(db: Database, { task }: Scope) {
  return db
    .selectFrom('analytics_tasks')
    .select('id')
    .where('workspace_id', '=', task.workspace_id)
    .where('project_id', '=', task.project_id)
    .where('id', '=', task.id)
    .where('lease_owner', '=', task.lease_owner)
    .where('status', '=', 'running')
    .where('lease_expires_at', '>', sql<Date>`clock_timestamp()`)
    .forUpdate()
    .executeTakeFirst();
}
export function endedTask(db: Database, { task }: Scope) {
  return db
    .selectFrom('analytics_tasks')
    .select('id')
    .where('workspace_id', '=', task.workspace_id)
    .where('project_id', '=', task.project_id)
    .where('id', '=', task.id)
    .where('status', 'in', ['failed', 'cancelled'])
    .forUpdate()
    .executeTakeFirst();
}
export function latestDispatch(
  db: Database,
  run: { workspace_id: string; project_id: string },
  callId: string,
) {
  return db
    .selectFrom('search_intelligence_dispatch_attempts')
    .selectAll()
    .where('workspace_id', '=', run.workspace_id)
    .where('project_id', '=', run.project_id)
    .where('call_id', '=', callId)
    .where('phase', '=', 'dispatch')
    .orderBy('ordinal', 'desc')
    .executeTakeFirst();
}
type RunRef = { id: string; workspace_id: string; project_id: string };

export function scopedDataset(db: Database, run: RunRef, scopeHash: string) {
  return db
    .selectFrom('search_intelligence_datasets')
    .selectAll()
    .where('workspace_id', '=', run.workspace_id)
    .where('project_id', '=', run.project_id)
    .where('run_id', '=', run.id)
    .where('scope_hash', '=', scopeHash)
    .forUpdate()
    .executeTakeFirst();
}
export function callDataset(db: Database, run: RunRef, datasetId: string) {
  return db
    .selectFrom('search_intelligence_datasets')
    .selectAll()
    .where('workspace_id', '=', run.workspace_id)
    .where('project_id', '=', run.project_id)
    .where('id', '=', datasetId)
    .forUpdate()
    .executeTakeFirstOrThrow();
}
export function runDatasets(db: Database, run: RunRef) {
  return db
    .selectFrom('search_intelligence_datasets')
    .select(['status', 'coverage'])
    .where('workspace_id', '=', run.workspace_id)
    .where('project_id', '=', run.project_id)
    .where('run_id', '=', run.id)
    .execute();
}
/** The attempt's recorded outcome, if one was already written. */
export function priorOutcome(
  db: Database,
  call: { workspace_id: string; project_id: string; id: string },
  ordinal: number,
) {
  return db
    .selectFrom('search_intelligence_dispatch_attempts')
    .select('id')
    .where('workspace_id', '=', call.workspace_id)
    .where('project_id', '=', call.project_id)
    .where('call_id', '=', call.id)
    .where('ordinal', '=', ordinal)
    .where('phase', '=', 'outcome')
    .executeTakeFirst();
}
