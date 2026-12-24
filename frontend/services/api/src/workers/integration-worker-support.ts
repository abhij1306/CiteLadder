import { addDays } from '../calendar-days.ts';
import { policy } from '../config.ts';
import { analytics } from '../config/connected-data.ts';
import type { Database } from '../db/database.ts';
import { isTransientDatabaseError } from '../db/errors.ts';
import { logLaneFault } from '../queue/lane-log.ts';
import { INTEGRATION_LANE } from '../queue/task-queue.ts';
import { databaseFaultRetrySeconds } from '../queue/task-calls.ts';
import { ApiError } from '../errors.ts';
import { IntegrationError } from '../integrations/client.ts';
import {
  integrationPolicy,
  type Dataset,
  type integrationSettings,
} from '../integrations/config.ts';
import { recordIntegrationEvents } from '../integrations/events.ts';
import { getLogger } from '../logging.ts';
import type { TaskFor } from '../queue/task-queue.ts';

const logger = getLogger('workers.integrations');

function valueDate(value: string): string {
  return value.slice(0, 10);
}

export function templateRange(
  run: Readonly<{ window_start: string; window_end: string }>,
  template: Dataset,
): { start: string; end: string } {
  const end = valueDate(run.window_end);
  if (template.window_days === undefined) return { start: valueDate(run.window_start), end };
  return { start: addDays(end, -(template.window_days - 1)), end };
}

export function importTemplates(template: Dataset, syncKind: string): Dataset[] {
  if (!template.window) return [template];
  if (syncKind === integrationPolicy.contracts.SYNC_KIND_BACKFILL) return [];
  return analytics.snapshot_window_days.map((days) => ({
    ...template,
    dataset: `${template.dataset}_${days}d`,
    window_days: days,
  }));
}

const SECRET_KEY = /secret|password|api[_-]?key|credential|token|authorization/iu;

function rejectionText(failure: unknown): string {
  const redacted = (key: string, value: unknown) => (SECRET_KEY.test(key) ? '[redacted]' : value);
  try {
    return JSON.stringify(failure, redacted)?.slice(0, 512) ?? 'Unknown integration failure';
  } catch {
    return 'Unserializable integration failure';
  }
}

export function startedEvents(trx: Database, runs: readonly TaskFor<'integration_sync_runs'>[]) {
  return recordIntegrationEvents(
    trx,
    runs.map((run) => ({
      workspaceId: run.workspace_id,
      connectionId: run.connection_id,
      type: 'integration.sync_started',
      message: 'Integration sync started',
      payload: { sync_run_id: run.id },
    })),
  );
}

function retryableFailure(failure: unknown): boolean {
  return (
    (failure instanceof IntegrationError && failure.retryable) ||
    (failure instanceof ApiError && failure.retryable === true) ||
    isTransientDatabaseError(failure)
  );
}

type Attempted = Readonly<{ attempt_count: number; max_attempts: number; created_at: Date }>;
type RetrySettings = Pick<
  ReturnType<typeof integrationSettings>,
  'retry_base_delay_seconds' | 'retry_max_delay_seconds'
>;

function retryDelay(run: Attempted, failure: unknown, settings: RetrySettings): number {
  if (failure instanceof IntegrationError && failure.retryAfter !== null)
    return Math.min(failure.retryAfter, settings.retry_max_delay_seconds);
  if (failure instanceof IntegrationError && failure.httpStatus === 429)
    return settings.retry_max_delay_seconds;
  return Math.min(
    settings.retry_base_delay_seconds * 2 ** Math.max(0, run.attempt_count - 1),
    settings.retry_max_delay_seconds,
  );
}

export function retryPlan(
  run: Attempted,
  failure: unknown,
  { now, settings }: { now: Date; settings: RetrySettings },
) {
  const { retry_wait: waiting, failed } = policy.task_queue.statuses;
  const uncounted = databaseFaultRetrySeconds(failure, { since: run.created_at, at: now });
  const attempt_count = run.attempt_count - (uncounted === null ? 0 : 1);
  if (uncounted === null && (!retryableFailure(failure) || attempt_count >= run.max_attempts))
    return { retry: false, status: failed, attempt_count, available_at: now, completed_at: now };
  const seconds = uncounted ?? retryDelay(run, failure, settings);
  const available_at = new Date(now.getTime() + seconds * 1000);
  return { retry: true, status: waiting, attempt_count, available_at, completed_at: null };
}

type SyncRun = { id: string; sync_kind: string };

export const logSyncFault = (run: SyncRun, event: string, error: unknown) =>
  logLaneFault(
    logger,
    { event, lane: INTEGRATION_LANE.table, kind: run.sync_kind, error },
    { sync_run_id: run.id },
  );

export function storedFailure(failure: unknown, run: SyncRun) {
  if (failure instanceof IntegrationError || failure instanceof ApiError)
    return { error_code: failure.code, error_detail: failure.message.slice(0, 512) };
  const error = failure instanceof Error ? failure : new Error(rejectionText(failure));
  logSyncFault(run, 'integration_sync_error', error);
  return {
    error_code: integrationPolicy.contracts.ERROR_PROVIDER_API,
    error_detail: integrationPolicy.sync_failed_detail,
  };
}
