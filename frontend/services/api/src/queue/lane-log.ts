import { causedByOwnFault } from '../db/errors.ts';
import { firstOfOutage } from '../db/interruptions.ts';
import { failureFacts, getLogger, type Logger } from '../logging.ts';
import { InputsChangedError } from './executor.ts';

const logger = getLogger('queue.lanes');

type LaneTask = { id: string; workspace_id: string; attempt_count: number };

type LaneFailure = {
  phase: string;
  kind?: string;
  startedAt: number;
  attempt?: number;
  outcome?: 'retry' | 'failed';
  error?: unknown;
  code?: string;
  facts?: Readonly<Record<string, string | number | null | undefined>>;
};

type LaneFault = { event: string; lane: string; kind: string; error: unknown };

const firstOfLane = ({ lane, kind }: Pick<LaneFault, 'lane' | 'kind'>) =>
  firstOfOutage(`${lane}:${kind}`);

export function logLaneFault(log: Logger, fault: LaneFault, fields: Record<string, unknown>) {
  if (causedByOwnFault(fault.error) && !firstOfLane(fault))
    log.info(fault.event, { ...fields, ...failureFacts(fault.error) });
  else log.exception(fault.event, fault.error, fields);
}

function failureLevel(lane: string, { phase, kind = phase, outcome, error }: LaneFailure) {
  if (outcome === 'retry' && error instanceof InputsChangedError) return 'info';
  if (outcome === 'failed' || !causedByOwnFault(error)) return 'warning';
  return firstOfLane({ lane, kind }) ? 'error' : 'info';
}

export function logLaneFailure(lane: string, task: LaneTask, failure: LaneFailure): void {
  const facts =
    failure.error === undefined
      ? { error_class: null, error_code: null }
      : failureFacts(failure.error);
  logger[failureLevel(lane, failure)]('lane_task_failed', {
    ...failure.facts,
    lane,
    task_id: task.id,
    workspace_id: task.workspace_id,
    attempt: failure.attempt ?? task.attempt_count,
    phase: failure.phase,
    outcome: failure.outcome ?? null,
    elapsed_ms: Math.round(performance.now() - failure.startedAt),
    error_class: facts.error_class,
    error_code: facts.error_code ?? failure.code ?? null,
  });
}

export function logLeaseLost(
  lane: string,
  task: Omit<LaneTask, 'attempt_count'> & { attempt_count: number | null },
  phase: 'heartbeat' | 'fence',
): void {
  logger.warning('lane_lease_lost', {
    lane,
    task_id: task.id,
    workspace_id: task.workspace_id,
    attempt: task.attempt_count,
    phase,
  });
}
