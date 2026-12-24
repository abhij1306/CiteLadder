import type { RankCadence, RankRun } from '@citeladder/contracts/rank-tracking';

import { auditRuntime, type AuditRuntime } from '../audits/config.ts';
import { createAuditsInTransaction, type AuditLaunch } from '../audits/creation.ts';
import { canMeasure } from '../audits/freeze.ts';
import { rankScheduleCreate } from '../audits/schedule-inputs.ts';
import { createSchedule, deleteSchedule, updateSchedule } from '../audits/schedules.ts';
import { policy } from '../config.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { ApiError, notFound } from '../errors.ts';
import type { ProjectScope as Scope } from '../projects/brand-profile.ts';
import { resolveMarkets } from '../projects/markets.ts';
import { activeKeywords } from './keywords.ts';

const rt = policy.rank_tracking;
const TERMINAL = policy.audits.constants.audit_terminal_statuses;
const statuses = policy.task_queue.statuses;
const DERIVING = [statuses.queued, statuses.running, statuses.retry_wait];

async function promptSetOf(db: Database, scope: Scope) {
  const set = await db
    .selectFrom('prompt_sets')
    .select('id')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .orderBy('created_at')
    .orderBy('id')
    .executeTakeFirst();
  if (!set) throw notFound('Prompt set');
  return set.id;
}

function rankAudits(db: Database, scope: Scope) {
  return db
    .selectFrom('audits')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('audit_scope', '=', rt.audit_scope);
}

export async function rankRunning(db: Database, scope: Scope) {
  const [auditing, deriving] = await Promise.all([
    rankAudits(db, scope)
      .select('id')
      .where('status', 'not in', TERMINAL)
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom('analytics_tasks')
      .select('id')
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('task_kind', '=', rt.task_kind)
      .where('status', 'in', DERIVING)
      .limit(1)
      .executeTakeFirst(),
  ]);
  return auditing !== undefined || deriving !== undefined;
}

async function measurableMarkets(db: Database, scope: Scope) {
  const rows = await activeKeywords(db, scope).select('market_id').distinct().execute();
  const markets = await resolveMarkets(
    db,
    scope,
    rows.map((row) => row.market_id),
  );
  return markets.filter((market) => canMeasure(rt.engine, market));
}

export async function rankRun(
  db: Database,
  scope: Scope,
  auditIds: readonly string[],
): Promise<RankRun> {
  const tasks = await db
    .selectFrom('audits')
    .select((eb) => eb.fn.sum<string>('requested_count').as('checks'))
    .where('workspace_id', '=', scope.workspaceId)
    .where('id', 'in', [...auditIds])
    .executeTakeFirst();
  return { audit_ids: [...auditIds], checks: Number(tasks?.checks ?? 0) };
}

export async function launchRankAudits(
  db: Database,
  scope: Scope,
  input: { launch: AuditLaunch; runtime: AuditRuntime; at: Date },
): Promise<RankRun> {
  const markets = await measurableMarkets(db, scope);
  if (!markets.length) return { audit_ids: [], checks: 0 };
  const ids = await createAuditsInTransaction(
    db,
    scope.workspaceId,
    {
      project_id: scope.projectId,
      prompt_set_id: await promptSetOf(db, scope),
      prompt_ids: [],
      engines: [rt.engine],
      market_ids: markets.map((market) => market.id),
      repetitions: 1,
      audit_scope: rt.audit_scope,
    },
    input.launch,
    input.runtime,
    input.at,
  );
  return rankRun(db, scope, ids);
}

function lockProject(db: Database, scope: Scope) {
  return db
    .selectFrom('projects')
    .select('id')
    .where('workspace_id', '=', scope.workspaceId)
    .where('id', '=', scope.projectId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

export async function launchScheduledRankAudits(
  db: Database,
  scope: Scope,
  input: Parameters<typeof launchRankAudits>[2],
): Promise<RankRun> {
  await lockProject(db, scope);
  if (await rankRunning(db, scope)) return { audit_ids: [], checks: 0 };
  return launchRankAudits(db, scope, input);
}

export function runRankCheck(db: Database, scope: Scope, runtime: AuditRuntime = auditRuntime()) {
  return inTransaction(db, async (trx) => {
    await lockProject(trx, scope);
    if (await rankRunning(trx, scope))
      throw new ApiError(409, 'A rank check is already running for this project', {
        code: 'rank_check_active',
      });
    const run = await launchRankAudits(trx, scope, {
      launch: { trigger: 'manual' },
      runtime,
      at: new Date(),
    });
    if (!run.audit_ids.length)
      throw new ApiError(422, 'Add a keyword in a market Google search can measure', {
        code: 'rank_keywords_required',
      });
    return run;
  });
}

export function rankSchedules(db: Database, scope: Scope) {
  return db
    .selectFrom('audit_schedules')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('audit_scope', '=', rt.audit_scope);
}

export function setRankSchedule(db: Database, scope: Scope, cadence: RankCadence | null) {
  return inTransaction(db, async (trx) => {
    await lockProject(trx, scope);
    const [current, ...extra] = await rankSchedules(trx, scope).select('id').execute();
    for (const schedule of extra) await deleteSchedule(trx, scope, schedule.id); // NOSONAR
    if (cadence === null) {
      if (current) await deleteSchedule(trx, scope, current.id);
      return;
    }
    if (current) {
      await updateSchedule(trx, scope, current.id, { cadence, enabled: true });
      return;
    }
    await createSchedule(
      trx,
      scope,
      rankScheduleCreate.parse({
        prompt_set_id: await promptSetOf(trx, scope),
        audit_scope: rt.audit_scope,
        cadence,
        engines: [rt.engine],
        repetitions: 1,
      }),
    );
  });
}
