import { ACTIVE_CRAWL_STATUSES, isActiveCrawl } from '@citeladder/contracts/site-health';
import { sql } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { getLogger } from '../logging.ts';
import { assessCrawl, LIFECYCLE_KINDS, saveState } from './crawl-assessment.ts';
import { pageRerunSql } from './page-rerun.ts';
import type { CrawlCadences } from './refresh-cadence.ts';
import type { SiteWorkerSettings } from './runtime.ts';
import { publishRunningIssues } from './issue-catalog.ts';
import {
  provisionalSummary,
  refreshLiveScoreSummary,
  refreshRunningScoreSummary,
  writeScoreSummary,
  type LiveSummary,
} from './snapshot.ts';
import { CRAWL_COLUMNS, loadActiveCrawl, type Crawl } from './site-task.ts';
import { persistLiveCounters, persistTerminalCounters } from './terminal-counters.ts';
import { botBlockCounts, botBlockShareReached } from './task-outcome.ts';
import { drainedFinalizeTask, enqueueFinalize, failFinalization } from './terminal-publication.ts';

const logger = getLogger('app.workers.site_health.lifecycle');
const TERMINAL_TASK = policy.task_queue.terminal;
const TERMINAL_STATUSES = sql.join(TERMINAL_TASK.map((status) => sql.lit(status)));
const CODES = policy.site_health.page_analysis.acquisition.error_codes;
const OVERDUE = CODES.crawl_overdue;
const BOT_BLOCK_STOP = policy.site_health.crawl.bot_block_stop;

type ReconcileOptions = {
  refreshScore?: boolean;
};

type Score = () => Promise<LiveSummary | null>;

async function settleDrained(db: Database, crawl: Crawl, score: Score) {
  const task = await drainedFinalizeTask(db, crawl);
  if (task && TERMINAL_TASK.includes(task.status)) return failFinalization(db, crawl, task);
  await saveState(db, crawl);
  if (task) return;
  const payload = await score();
  if (payload) await writeScoreSummary(db, crawl, payload);
  await enqueueFinalize(db, crawl, 'drained');
}

async function reconcileLockedCrawl(db: Database, crawl: Crawl, options: ReconcileOptions = {}) {
  if (crawl.status === 'cancelled') return persistTerminalCounters(db, crawl);
  if (!isActiveCrawl(crawl.status)) return;
  const rescore = options.refreshScore ?? true;
  const { drained } = await assessCrawl(db, crawl);
  if (drained)
    return settleDrained(db, crawl, async () => (rescore ? provisionalSummary(db, crawl) : null));
  await saveState(db, crawl);
  if (rescore) await refreshLiveScoreSummary(db, crawl);
}

type Assessed =
  | { kind: 'settled' }
  | { kind: 'recount' }
  | { kind: 'active'; crawl: Crawl; drained: boolean; score: LiveSummary | null };

async function assessUnlocked(
  db: Database,
  read: Crawl,
  options: ReconcileOptions,
): Promise<Assessed> {
  const crawl = { ...read };
  if (crawl.status === 'cancelled') return { kind: 'recount' };
  if (!isActiveCrawl(crawl.status)) return { kind: 'settled' };
  const { drained } = await assessCrawl(db, crawl);
  const rescore =
    (options.refreshScore ?? true) && !(drained && (await drainedFinalizeTask(db, crawl)));
  return {
    kind: 'active',
    crawl,
    drained,
    score: rescore ? await provisionalSummary(db, crawl) : null,
  };
}

async function applyAssessed(db: Database, assessed: Extract<Assessed, { kind: 'active' }>) {
  const { crawl, score } = assessed;
  if (assessed.drained) return settleDrained(db, crawl, async () => score);
  await saveState(db, crawl);
  if (score) await writeScoreSummary(db, crawl, score);
}

function lockCrawl(db: Database, workspaceId: string, crawlId: string) {
  return db
    .selectFrom('site_crawls')
    .select(CRAWL_COLUMNS)
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', crawlId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

const stateMoved = (read: Crawl, locked: Crawl) =>
  locked.updated_at.getTime() !== read.updated_at.getTime() ||
  (
    [
      'status',
      'discovery_status',
      'analysis_status',
      'admitted_url_count',
      'discovered_url_count',
    ] as const
  ).some((column) => locked[column] !== read[column]);

export async function reconcileCrawl(
  db: Database,
  workspaceId: string,
  crawlId: string,
  options: ReconcileOptions = {},
) {
  const read = await db
    .selectFrom('site_crawls')
    .select(CRAWL_COLUMNS)
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', crawlId)
    .executeTakeFirst();
  if (!read) return;
  const assessed = await assessUnlocked(db, read, options);
  if (assessed.kind === 'settled') return;
  await db.transaction().execute(async (trx) => {
    const crawl = await lockCrawl(trx, workspaceId, crawlId);
    if (!crawl) return;
    await (assessed.kind === 'active' && !stateMoved(read, crawl)
      ? applyAssessed(trx, assessed)
      : reconcileLockedCrawl(trx, crawl, options));
  });
}

type SettledTask = { id: string; crawl_id: string; workspace_id: string };

function settledRow(db: Database, task: SettledTask) {
  return db
    .selectFrom((eb) =>
      eb
        .selectFrom('site_crawl_tasks')
        .select(['crawl_id', 'workspace_id', 'task_kind', 'status', 'result_artifact_id'])
        .where('id', '=', task.id)
        .offset(0)
        .as('t'),
    )
    .innerJoin('site_crawls as c', (join) =>
      join.onRef('c.id', '=', 't.crawl_id').onRef('c.workspace_id', '=', 't.workspace_id'),
    )
    .select([
      't.task_kind',
      't.status',
      't.result_artifact_id',
      'c.status as crawl_status',
      'c.analysis_status',
      'c.admitted_url_count',
      sql<boolean>`exists (
        select 1 from site_crawl_tasks o
        where o.crawl_id = t.crawl_id and o.workspace_id = t.workspace_id
          and o.task_kind = any(${LIFECYCLE_KINDS}::text[])
          and o.status not in (${TERMINAL_STATUSES}))`.as('outstanding'),
    ])
    .where('t.crawl_id', '=', task.crawl_id)
    .where('t.workspace_id', '=', task.workspace_id)
    .executeTakeFirst();
}

function settlement(row: NonNullable<Awaited<ReturnType<typeof settledRow>>>) {
  const running = row.crawl_status === 'running';
  const analyzed =
    row.task_kind === 'analyze' && (row.status !== 'succeeded' || row.result_artifact_id !== null);
  return analyzed && running && row.analysis_status === 'running' && row.outstanding
    ? 'analysis_progress'
    : 'boundary';
}

type Due = ReturnType<typeof progressDue>;
type AfterTask = { cadence: CrawlCadences; pagesInFlight?: boolean };

function progressDue(cadence: CrawlCadences, crawlId: string, pages: number) {
  return {
    score: cadence.score.admits(crawlId, { pages }),
    issues: cadence.issues.admits(crawlId, { pages }),
    counters: cadence.counters.admits(crawlId),
  };
}

const idle = (due: Due) => !due.score && !due.issues && !due.counters;

function earlyProgress({ cadence, pagesInFlight }: AfterTask, crawlId: string) {
  const pages = pagesInFlight ? cadence.admitted.get(crawlId) : undefined;
  return pages === undefined ? null : progressDue(cadence, crawlId, pages);
}

async function publishProgress(db: Database, task: SettledTask, due: Due) {
  if (idle(due)) return;
  const crawl = await loadActiveCrawl(db, task);
  if (!crawl) return;
  if (due.score) await refreshRunningScoreSummary(db, crawl);
  if (due.issues) await publishRunningIssues(db, crawl);
  if (due.counters) await persistLiveCounters(db, crawl);
}

export async function reconcileAfterTask(db: Database, task: SettledTask, after: AfterTask) {
  const { cadence } = after;
  const early = earlyProgress(after, task.crawl_id);
  if (early && idle(early)) return;
  const row = await settledRow(db, task);
  if (!row || !TERMINAL_TASK.includes(row.status)) return;
  const kind = settlement(row);
  switch (kind) {
    case 'boundary':
      cadence.admitted.delete(task.crawl_id);
      await reconcileCrawl(db, task.workspace_id, task.crawl_id, {
        refreshScore: row.task_kind === 'analyze' && row.status === 'succeeded',
      });
      await publishProgress(db, task, { score: false, issues: false, counters: true });
      return;
    case 'analysis_progress':
      cadence.admitted.set(task.crawl_id, row.admitted_url_count);
      await publishProgress(
        db,
        task,
        early ?? progressDue(cadence, task.crawl_id, row.admitted_url_count),
      );
      return;
    default: {
      const unhandled: never = kind;
      return unhandled;
    }
  }
}

async function eachCrawl<T extends { id: string }>(
  crawls: T[],
  failure: string,
  work: (crawl: T) => Promise<unknown>,
) {
  let acted = 0;
  for (const crawl of crawls)
    try {
      if ((await work(crawl)) !== false) acted++; // NOSONAR
    } catch (error) {
      logger.exception(failure, error, { crawl_id: crawl.id });
    }
  return acted;
}

export async function reconcileStalled(db: Database, settings: SiteWorkerSettings['lifecycle']) {
  if (settings.stalledSeconds <= 0) return 0;
  const cutoff = new Date(Date.now() - settings.stalledSeconds * 1000);
  const stalled = await db
    .selectFrom('site_crawls as c')
    .select(['c.id', 'c.workspace_id'])
    .where('c.status', 'in', ACTIVE_CRAWL_STATUSES)
    .where('c.updated_at', '<', cutoff)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('site_crawl_tasks as t')
            .select('t.id')
            .whereRef('t.crawl_id', '=', 'c.id')
            .whereRef('t.workspace_id', '=', 'c.workspace_id')
            .where('t.status', 'not in', TERMINAL_TASK),
        ),
      ),
    )
    .orderBy('c.updated_at')
    .limit(settings.batch)
    .execute();
  return eachCrawl(stalled, 'stalled crawl reconcile failed', async (crawl) => {
    logger.warning('reconciling stalled crawl with no outstanding tasks', {
      crawl_id: crawl.id,
    });
    await reconcileCrawl(db, crawl.workspace_id, crawl.id);
  });
}

function overdueCrawls(db: Database, settings: SiteWorkerSettings['lifecycle'], crawlId?: string) {
  const at = (seconds: number) => new Date(Date.now() - seconds * 1000);
  const started = sql<Date>`coalesce(c.started_at, c.created_at)`;
  const tasks = sql`site_crawl_tasks t where t.workspace_id = c.workspace_id and t.crawl_id = c.id`;
  const idleSince = at(settings.noProgressSeconds);
  const progressed = sql<Date>`greatest(${started},
    (select max(t.completed_at) from ${tasks}),
    (select max(t.heartbeat_at) from ${tasks} and t.task_kind = 'finalize'))`;
  const landedBatch = sql<boolean>`exists (select 1 from site_page_analyses p
    where p.crawl_id = c.id and p.is_current and p.finalized_at >= ${idleSince})`;
  return db
    .selectFrom('site_crawls as c')
    .select(['c.id', 'c.workspace_id'])
    .where('c.status', 'in', ACTIVE_CRAWL_STATUSES)
    .$if(crawlId !== undefined, (query) => query.where('c.id', '=', crawlId ?? ''))
    .where((eb) =>
      eb.or([
        eb(started, '<', at(settings.overdueSeconds)),
        eb.and([eb(progressed, '<', idleSince), eb.not(landedBatch)]),
      ]),
    )
    .orderBy('c.created_at')
    .limit(settings.batch)
    .execute();
}

export async function reconcileOverdue(db: Database, settings: SiteWorkerSettings['lifecycle']) {
  if (settings.overdueSeconds <= 0) return 0;
  const candidates = await overdueCrawls(db, settings);
  return eachCrawl(candidates, 'overdue crawl reconcile failed', async (candidate) => {
    const abandoned = await db.transaction().execute(async (trx) => {
      const crawl = await lockCrawl(trx, candidate.workspace_id, candidate.id);
      if (!crawl || !isActiveCrawl(crawl.status)) return null;
      if (!(await overdueCrawls(trx, settings, crawl.id)).length) return null;
      const now = new Date();
      const failed = await trx
        .updateTable('site_crawl_tasks')
        .set({
          status: 'failed',
          lease_owner: null,
          lease_expires_at: null,
          heartbeat_at: null,
          completed_at: now,
          updated_at: now,
          error_code: OVERDUE,
          error_detail: 'crawl stopped making progress or exceeded its wall-clock cap',
        })
        .where('workspace_id', '=', crawl.workspace_id)
        .where('crawl_id', '=', crawl.id)
        .where('status', 'not in', TERMINAL_TASK)
        .returning('id')
        .execute();
      await reconcileLockedCrawl(trx, crawl);
      return failed.length;
    });
    if (abandoned === null) return false;
    logger.warning('terminalized overdue crawl', {
      crawl_id: candidate.id,
      abandoned_tasks: abandoned,
    });
    return true;
  });
}

async function liveCountersAllowStop(db: Database, crawl: Pick<Crawl, 'workspace_id' | 'id'>) {
  const share = sql`${BOT_BLOCK_STOP.blocked_share}::numeric`;
  const row = await db
    .selectFrom('site_crawls')
    .select(
      sql<boolean>`live_counters is null or coalesce((live_counters->>'analyzed')::int, 0) * ${share}
        <= (1 - ${share}) * (coalesce((live_counters->>'blocked')::int, 0)
          + coalesce((live_counters->>'errors')::int, 0))`.as('reachable'),
    )
    .where('workspace_id', '=', crawl.workspace_id)
    .where('id', '=', crawl.id)
    .executeTakeFirst();
  return row?.reachable === true;
}

async function botBlocked(db: Database, crawl: Pick<Crawl, 'workspace_id' | 'id'>) {
  const row = await db
    .selectFrom('site_crawl_tasks')
    .select(botBlockCounts('site_crawl_tasks'))
    .where('workspace_id', '=', crawl.workspace_id)
    .where('crawl_id', '=', crawl.id)
    .where('task_kind', '=', 'analyze')
    .executeTakeFirstOrThrow();
  return botBlockShareReached(row);
}

export async function stopBotBlockedCrawl(
  db: Database,
  target: { workspace_id: string; crawl_id: string },
) {
  const scope = { workspace_id: target.workspace_id, id: target.crawl_id };
  if (!(await liveCountersAllowStop(db, scope)) || !(await botBlocked(db, scope))) return false;
  const stopped = await db.transaction().execute(async (trx) => {
    const crawl = await lockCrawl(trx, scope.workspace_id, scope.id);
    if (!crawl || !isActiveCrawl(crawl.status) || !(await botBlocked(trx, crawl))) return 0;
    const now = new Date();
    const cancelled = await trx
      .updateTable('site_crawl_tasks')
      .set({
        status: 'cancelled',
        lease_owner: null,
        lease_expires_at: null,
        heartbeat_at: null,
        completed_at: now,
        updated_at: now,
        error_code: CODES.crawl_bot_blocked,
        error_detail: 'not fetched: the site bot-blocked this crawl',
      })
      .where('workspace_id', '=', crawl.workspace_id)
      .where('crawl_id', '=', crawl.id)
      .where('task_kind', 'in', LIFECYCLE_KINDS)
      .where('status', 'not in', TERMINAL_TASK)
      .returning('id')
      .execute();
    if (cancelled.length) await reconcileLockedCrawl(trx, crawl);
    return cancelled.length;
  });
  if (stopped)
    logger.warning('stopped bot-blocked crawl', { crawl_id: scope.id, stopped_tasks: stopped });
  return stopped > 0;
}

export async function publishCancelledCrawls(
  db: Database,
  settings: Pick<SiteWorkerSettings['lifecycle'], 'batch' | 'cancelledWindowSeconds'>,
) {
  const since = new Date(Date.now() - settings.cancelledWindowSeconds * 1000);
  const pending = await db
    .selectFrom('site_crawls as c')
    .select(['c.id', 'c.workspace_id'])
    .where('c.status', '=', 'cancelled')
    .where('c.completed_at', '>', since)
    .where(
      sql<boolean>`not exists (
      select 1 from site_health_snapshots s
      where s.crawl_id = c.id and s.workspace_id = c.workspace_id)`,
    )
    .where(
      sql<boolean>`not exists (
      select 1 from site_crawl_tasks t
      where t.crawl_id = c.id and t.workspace_id = c.workspace_id
        and t.task_kind = 'finalize' and t.status <> 'cancelled')`,
    )
    .where(
      sql<boolean>`not (${pageRerunSql} and exists (
      select 1 from site_crawl_tasks t
      where t.crawl_id = c.id and t.workspace_id = c.workspace_id
        and t.task_kind = 'change_intel'))`,
    )
    .where(
      sql<boolean>`(
      exists (
        select 1 from site_page_analyses p
        join monitored_site_urls m on m.site_url_id = p.site_url_id
          and m.workspace_id = p.workspace_id and m.project_id = p.project_id and m.active
        where p.crawl_id = c.id and p.workspace_id = c.workspace_id and p.status = 'completed')
      or exists (
        select 1 from (
          select distinct on (t.site_url_id) t.classification_expected
          from site_crawl_tasks t
          join monitored_site_urls m on m.site_url_id = t.site_url_id
            and m.workspace_id = t.workspace_id and m.project_id = c.project_id and m.active
          where t.crawl_id = c.id and t.workspace_id = c.workspace_id and t.task_kind = 'analyze'
          order by t.site_url_id, t.generation desc, t.id desc) latest
        where latest.classification_expected))`,
    )
    .orderBy('c.completed_at', 'desc')
    .limit(settings.batch)
    .execute();
  return eachCrawl(pending, 'cancelled crawl publication failed', (target) =>
    db.transaction().execute(async (trx) => {
      const crawl = await lockCrawl(trx, target.workspace_id, target.id);
      if (crawl?.status !== 'cancelled') return false;
      await enqueueFinalize(trx, crawl, 'cancelled');
      return true;
    }),
  );
}

export async function pruneSupersededCancelledTasks(db: Database, batch: number) {
  const result = await sql`
    with doomed as (
      select t.workspace_id, t.id
      from site_crawls c
      join site_crawl_tasks t on t.workspace_id = c.workspace_id and t.crawl_id = c.id
      where c.status = 'cancelled' and t.status = 'cancelled'
        and t.attempt_count = 0 and t.result_artifact_id is null
        and exists (select 1 from site_health_snapshots s
          where s.workspace_id = c.workspace_id and s.crawl_id = c.id)
        and exists (select 1 from site_crawls n
          where n.workspace_id = c.workspace_id and n.project_id = c.project_id
            and n.created_at > c.created_at and n.status in ('completed', 'partially_completed')
            and not ${pageRerunSql})
      limit ${batch})
    delete from site_crawl_tasks t using doomed d
    where t.workspace_id = d.workspace_id and t.id = d.id`.execute(db);
  return Number(result.numAffectedRows ?? 0);
}
