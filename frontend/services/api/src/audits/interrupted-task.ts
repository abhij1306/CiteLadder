import { sql } from 'kysely';

import { policy } from '../config.ts';
import { databaseInterruption } from '../config/execution.ts';
import type { Database } from '../db/database.ts';
import { jittered } from '../db/interruptions.ts';
import {
  countProviderPoll,
  ownedAuditTask,
  parkAuditTask,
  type AuditTask,
} from '../queue/audit-queue.ts';
import { searchPolicy } from '../search-surfaces/dataforseo.ts';
import { auditPolicy } from './config.ts';
import { readFrozenConfiguration } from './frozen-configuration.ts';
import { holdWaitingTasks, pendingSubmission } from './maintenance.ts';
import { auditEvent } from './state.ts';

export type InterruptedTask = 'parked' | 'lost' | 'run_deadline' | 'recovery_deadline';

type Bounds = { at: Date; maxRunSeconds: number; recoveryDeadline: Date | null };
type Wave = { round: number; until: Date; joined: boolean };

const { event_task_retry: RETRY_EVENT, error_database_interrupted: INTERRUPTED } =
  auditPolicy.constants;
const after = (at: Date, seconds: number) => new Date(at.getTime() + seconds * 1000);

const earlier = (at: Date, bound: Date | null) => (bound && bound < at ? bound : at);

function deadlineOf(
  task: AuditTask,
  audit: { started_at: Date | null; configuration: unknown },
  { maxRunSeconds, recoveryDeadline }: Bounds,
) {
  if (recoveryDeadline || pendingSubmission(task) || !audit.started_at) return recoveryDeadline;
  const limit = readFrozenConfiguration(audit.configuration).max_run_seconds ?? maxRunSeconds;
  return after(audit.started_at, limit);
}

function waitSeconds(rounds: number, at: Date, deadline: Date | null) {
  const { taskParkSeconds, taskParkMaxSeconds } = databaseInterruption;
  const left = deadline ? (deadline.getTime() - at.getTime()) / 1000 : Infinity;
  const longest = Math.max(taskParkSeconds, Math.min(taskParkMaxSeconds, left / 2));
  return Math.min(longest, taskParkSeconds * 2 ** (rounds - 1));
}

async function nextWave(
  db: Database,
  task: AuditTask,
  { at, deadline }: { at: Date; deadline: Date | null },
): Promise<Wave> {
  const { rows } = await sql<{ round: number; until: Date; own: number; progressed: boolean }>`
    with parked as (
      select e.created_at, e.payload from audit_events e
      where e.audit_id = ${task.audit_id} and e.workspace_id = ${task.workspace_id}
        and e.event_type = ${RETRY_EVENT} and e.payload ->> 'error_code' = ${INTERRUPTED}
        and e.payload ? 'until')
    select (l.payload ->> 'round')::int as round, (l.payload ->> 'until')::timestamptz as until,
      (select count(*)::int from parked p where p.payload ->> 'task_id' = ${task.id}) as own,
      exists (select 1 from audit_tasks t where t.audit_id = ${task.audit_id}
        and t.workspace_id = ${task.workspace_id} and t.status = ${policy.task_queue.statuses.succeeded}
        and t.completed_at > l.created_at) as progressed
    from (select * from parked order by created_at desc limit 1) l`.execute(db);
  const last = rows[0];
  const own = (last?.own ?? 0) + 1;
  if (last && last.until > at) return { round: last.round, until: last.until, joined: true };
  const round = last && !last.progressed ? last.round + 1 : 1;
  const seconds = waitSeconds(Math.max(round, own), at, deadline);
  const until = earlier(after(at, jittered(seconds * 1000) / 1000), deadline);
  return { round, until, joined: false };
}

async function availableAt(
  db: Database,
  task: AuditTask,
  { round, until, joined, deadline }: Wave & { deadline: Date | null },
) {
  if (round === 1) return until;
  const later = earlier(after(until, databaseInterruption.taskProbeSeconds), deadline);
  const probing = joined || (await holdWaitingTasks(db, task, { probe: until, rest: later }));
  return probing ? later : until;
}

export function parkInterruptedTask(
  db: Database,
  { claimed, owner, bounds }: { claimed: AuditTask; owner: string; bounds: Bounds },
): Promise<InterruptedTask> {
  const { at, recoveryDeadline } = bounds;
  return db.transaction().execute(async (trx) => {
    const locked = await ownedAuditTask(trx, claimed, owner);
    if (!locked) return 'lost';
    const { task, audit } = locked;
    const pending = pendingSubmission(task);
    const deadline = deadlineOf(task, audit, bounds);
    const polledOut =
      pending && !deadline && task.provider_poll_count >= searchPolicy.constants.poll_ceiling;
    if (polledOut || (deadline && at >= deadline))
      return recoveryDeadline ? 'recovery_deadline' : 'run_deadline';
    const wave = await nextWave(trx, task, { at, deadline });
    const available = await availableAt(trx, task, { ...wave, deadline });
    if (pending) await countProviderPoll(trx, task);
    await parkAuditTask(trx, task, pending ?? 'retry_wait', available, at);
    await auditEvent(
      trx,
      { workspaceId: task.workspace_id, auditId: task.audit_id },
      RETRY_EVENT,
      'task retry',
      {
        task_id: task.id,
        error_code: INTERRUPTED,
        round: wave.round,
        until: wave.until.toISOString(),
      },
      at,
    );
    return 'parked';
  });
}
