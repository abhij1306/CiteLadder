import { sql } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { isoDateText } from '../db/timestamps.ts';
import { WorkspaceScope } from '../db/workspace-scope.ts';
import { announceEvidence } from '../opportunities/evidence-announcement.ts';
import { enqueueTask } from '../queue/enqueue.ts';
import type { QueueTask } from '../queue/task-queue.ts';
import {
  InputsChangedError,
  payloadWindow,
  taskProject,
  TerminalExecutorError,
  type Executor,
} from '../queue/executor.ts';
import {
  ProjectionTooLargeError,
  TrafficProjectionBuilder,
  type ProjectionWindow,
} from './projection.ts';
import { PageDays, projectPageDays } from './page-days.ts';
import { DemandRevision, scanWindow } from './scan.ts';
import { textSpan } from '../text-order.ts';
import { isNonEmpty } from '../lists.ts';
import {
  importedDayCount,
  partitionQuality,
  partitionEpoch,
  searchConsoleAnchor,
  mappedProviders,
  datasetProvider,
} from '../integrations/partitions.ts';
import { subjectXactLock } from '../db/advisory-lock.ts';
import { projectHosts } from '../integrations/host-scope.ts';
import { readAiReferralSources } from '../referrals/persisted.ts';
import { generationStart, lastSyncedFrom, metricExtent, type LastSynced } from './last-synced.ts';
import { planTargets, windowsOf, type TargetWindow } from './snapshot-plan.ts';
import {
  deleteSnapshots,
  markOversized,
  markStale,
  persist,
  WINDOW_TOO_LARGE,
} from './snapshot-store.ts';

const p = policy.traffic;
type Quality = Record<string, Awaited<ReturnType<typeof partitionQuality>>>;
type Owner = { workspaceId: string; projectId: string };
type Run = Readonly<{
  task: QueueTask;
  owner: Owner;
  epoch: string;
  maxAttempts: number;
}>;

function locked<T>(db: Database, run: Run, write: (trx: Database) => Promise<T>) {
  return db.transaction().execute(async (trx) => {
    await subjectXactLock(trx, `traffic_snapshot:${run.owner.projectId}`);
    if ((await partitionEpoch(trx, run.owner, p.TRAFFIC_CONSUMED_DATASETS)) !== run.epoch)
      throw new InputsChangedError('Integration partitions changed during Traffic projection');
    return write(trx);
  });
}

async function dropGenerations(
  db: Database,
  run: Run,
  { lastSynced, oversized }: Readonly<{ lastSynced: LastSynced; oversized: readonly Span[] }>,
) {
  if (skipped(oversized, lastSynced.window)) return;
  const stale = await new WorkspaceScope(run.owner.workspaceId)
    .selectFrom(db, 'traffic_snapshots')
    .select('id')
    .where('project_id', '=', run.owner.projectId)
    .where('preset_window_days', 'is', null)
    .where('window_start', '=', generationStart(lastSynced.earliest))
    .where('window_end', '<', sql<Date>`${lastSynced.window[1]}::date`)
    .execute();
  const ids = stale.map((row) => row.id);
  if (ids.length === 0) return;
  await locked(db, run, (trx) => deleteSnapshots(trx, run.owner, ids));
}

type Span = Readonly<{ start: string; end: string }>;

const skipped = (oversized: readonly Span[], [start, end]: readonly [string, string]) =>
  oversized.some((window) => window.start === start && window.end === end);

function failOversized(oversized: readonly Span[]) {
  if (oversized.length === 0) return;
  const windows = oversized.map((window) => `${window.start} to ${window.end}`).join(', ');
  throw new TerminalExecutorError(
    WINDOW_TOO_LARGE,
    `Too many distinct pages and queries: ${windows}`,
  );
}

function tooLarge(error: unknown): false {
  if (error instanceof ProjectionTooLargeError) return false;
  throw error;
}

function markWindow(
  db: Database,
  run: Run & Readonly<{ lastSynced: LastSynced | null }>,
  { start, end, targets }: ReturnType<typeof windowsOf>[number],
) {
  const presets = targets.flatMap(({ preset }) => (preset === null ? [] : [preset]));
  return locked(db, run, (trx) =>
    markOversized(trx, run.owner, { start, end, presets, lastSynced: run.lastSynced }),
  );
}

async function projectWindows(
  db: Database,
  run: Run &
    Readonly<{
      targets: readonly TargetWindow[];
      datasets: readonly string[];
      allQuality: Quality;
      coverage: Record<string, unknown>;
      demand: { revision: DemandRevision; window: readonly [string, string] } | null;
      lastSynced: LastSynced | null;
      base: Omit<ProjectionWindow, 'windowStart' | 'windowEnd' | 'granularities'>;
      checkCancelled: (boundary: string) => Promise<void>;
    }>,
) {
  const verifying: string[] = [];
  const oversized: Span[] = [];
  for (const window of windowsOf(run.targets)) {
    const quality: Quality = {};
    for (const dataset of run.datasets)
      quality[dataset] = (run.allQuality[dataset] ?? []).filter(
        (q) => q.day >= window.start && q.day <= window.end,
      );
    const isDemand = window.start === run.demand?.window[0] && window.end === run.demand.window[1];
    const builder = new TrafficProjectionBuilder({
      ...run.base,
      windowStart: window.start,
      windowEnd: window.end,
      granularities: window.grains,
      statRowIds: isDemand,
    });
    for (const [dataset, days] of Object.entries(quality)) builder.partitionQuality(dataset, days);
    const scan = {
      builder,
      demand: isDemand ? run.demand.revision : null,
      checkCancelled: run.checkCancelled,
    };
    const scanned = scanWindow(db, { ...run.owner, ...window }, scan);
    const complete = await scanned.then(() => true, tooLarge); // NOSONAR
    if (!complete) {
      const { start, end } = window;
      oversized.push({ start, end });
      if (run.demand) await markWindow(db, run, window); // NOSONAR
      continue;
    }
    await run.checkCancelled('snapshot write'); // NOSONAR
    const evidence = { ...run.coverage, analytics_quality: quality };
    const preserve = run.demand === null;
    const written = await /* NOSONAR */ locked(db, run, async (trx) => {
      const ids: string[] = [];
      for (const target of window.targets) {
        const snapshotId = await /* NOSONAR */ persist(trx, {
          task: run.task,
          target,
          projection: builder.build(target.grain),
          coverage: evidence,
          preserve,
        });
        if (snapshotId && target.verifies) ids.push(snapshotId);
      }
      return ids;
    });
    verifying.push(...written);
  }
  return { verifying, oversized };
}

function overlappingWindows(db: Database, owner: Owner, window: readonly [string, string]) {
  return new WorkspaceScope(owner.workspaceId)
    .selectFrom(db, 'traffic_snapshots')
    .select([
      isoDateText(sql.ref('window_start')).as('start'),
      isoDateText(sql.ref('window_end')).as('end'),
      'granularity',
    ])
    .where('project_id', '=', owner.projectId)
    .where('preset_window_days', 'is', null)
    .where('window_start', '<=', sql<Date>`${window[1]}::date`)
    .where('window_end', '>=', sql<Date>`${window[0]}::date`)
    .execute();
}

function queueDemand(
  db: Database,
  { owner, maxAttempts }: Run,
  { window, revision }: Readonly<{ window: readonly [string, string]; revision: string }>,
) {
  return enqueueTask(db, {
    ...owner,
    kind: 'demand_snapshot_refresh',
    payload: {
      window_start: window[0],
      window_end: window[1],
      source_revision: revision,
      manual: false,
    },
    keyParts: [owner.projectId, ...window, 0, revision],
    maxAttempts,
  });
}

function executor(displayOnly: boolean): Executor {
  return async (task, { db, checkCancelled, maxAttempts }) => {
    const projectId = await taskProject(db, task);
    const owner = { workspaceId: task.workspace_id, projectId };
    const epoch = await partitionEpoch(db, owner, p.TRAFFIC_CONSUMED_DATASETS);
    const run: Run = { task, owner, epoch, maxAttempts };
    const { windowStart, windowEnd } = payloadWindow(task);
    const scope = new WorkspaceScope(task.workspace_id);
    const origin = await scope
      .selectFrom(db, 'site_health_profiles')
      .select('root_url')
      .where('project_id', '=', projectId)
      .executeTakeFirst();
    const anchor = await searchConsoleAnchor(db, task.workspace_id, projectId);
    const extent = await metricExtent(db, owner);
    const lastSynced = displayOnly ? null : lastSyncedFrom(extent);
    const existing = displayOnly
      ? await scope
          .selectFrom(db, 'traffic_snapshots')
          .select('granularity')
          .where('project_id', '=', projectId)
          .where('window_start', '=', sql<Date>`${windowStart}::date`)
          .where('window_end', '=', sql<Date>`${windowEnd}::date`)
          .where('stale_since', 'is', null)
          .execute()
      : [];
    const overlapping = displayOnly
      ? []
      : await overlappingWindows(db, owner, [windowStart, windowEnd]);
    const allowedHosts = await projectHosts(db, task.workspace_id, projectId);
    const plan = planTargets({
      displayOnly,
      windowStart,
      windowEnd,
      anchor,
      lastSynced,
      existing: existing.map((row) => row.granularity),
      overlapping,
    });
    const { demandWindow, targets, stale } = plan;
    if (!isNonEmpty(targets)) return;
    const referrals = await readAiReferralSources(db, { ...owner, ...textSpan(targets) });
    const demand = new DemandRevision(...demandWindow);
    const coverage = {
      earliest_date: extent.start,
      latest_date: extent.end,
      covered_days:
        extent.start && extent.end
          ? await importedDayCount(
              db,
              { ...owner, start: extent.start, end: extent.end },
              p.TRAFFIC_CONSUMED_DATASETS,
            )
          : 0,
    };
    const mapped = await mappedProviders(db, owner);
    const datasets = p.TRAFFIC_PROJECTED_DATASETS.filter((dataset) =>
      mapped.has(datasetProvider(dataset)),
    );
    const allQuality: Quality = {};
    for (const dataset of datasets)
      allQuality[dataset] = await partitionQuality(db, { ...owner, ...textSpan(targets) }, dataset); // NOSONAR
    const { verifying, oversized } = await projectWindows(db, {
      ...run,
      targets,
      datasets,
      allQuality,
      coverage,
      demand: displayOnly ? null : { revision: demand, window: demandWindow },
      lastSynced,
      base: { projectOrigin: origin?.root_url, allowedHosts, referrals },
      checkCancelled,
    });
    if (stale.length) await locked(db, run, (trx) => markStale(trx, owner, stale));
    if (lastSynced) await dropGenerations(db, run, { lastSynced, oversized });
    if (!displayOnly)
      await projectPageDays(
        db,
        { ...owner, ...textSpan(targets) },
        { days: new PageDays(origin?.root_url, allowedHosts), checkCancelled },
      );
    await locked(db, run, async (trx) => {
      await Promise.all(
        verifying.map((snapshotId) =>
          announceEvidence(
            trx,
            owner,
            { kind: 'traffic_snapshot', id: snapshotId },
            { refresh: null, revision: task.id, maxAttempts },
          ),
        ),
      );
      if (!displayOnly && !skipped(oversized, demandWindow))
        await queueDemand(trx, run, { window: demandWindow, revision: demand.revision() });
    });
    failOversized(oversized);
  };
}

export const refreshTrafficSnapshot = executor(false);
export const projectPerformanceRange = executor(true);
