import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { meterFor } from '../models/metering.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { getLogger } from '../logging.ts';
import { releaseOwnedLeases } from '../queue/recovery.ts';
import {
  SITE_HEALTH_LANE,
  suspectFilter,
  TaskQueue,
  type ClaimFilter,
  type SiteTask,
  type Suspects,
} from '../queue/task-queue.ts';
import { runLinkMetrics } from '../site-health/link-metrics.ts';
import { runArchitecture } from '../site-health/architecture.ts';
import { runAnalyze } from '../site-health/analyze-task.ts';
import { runSiteSetup } from '../site-health/site-setup-task.ts';
import { runFinalize } from '../site-health/finalize-task.ts';
import { runSiteTask, type SiteTaskWork } from '../site-health/site-task.ts';
import { SitePageFetcher } from '../site-health/page-fetch.ts';
import { runChangeIntel } from '../site-health/change-snapshot.ts';
import { siteWorkerSettings } from '../site-health/runtime.ts';
import { recoverExpiredLeases } from '../site-health/lease-recovery.ts';
import {
  publishCancelledCrawls,
  pruneSupersededCancelledTasks,
  reconcileAfterTask,
  reconcileCrawl,
  reconcileOverdue,
  reconcileStalled,
} from '../site-health/lifecycle.ts';
import { pruneSupersededUrlLists } from '../site-health/url-list-prune.ts';
import { crawlCadences, type CrawlCadences } from '../site-health/refresh-cadence.ts';
import { authorizeAcquisition } from '../web-evidence/acquisition.ts';
import { urlMap, type MapSite } from '../web-evidence/url-map.ts';

type TransactionRun = Extract<SiteTaskWork, { kind: 'transaction' }>['run'];
export type PeersDue = () => Promise<boolean>;
const WORK: Readonly<Record<string, SiteTaskWork>> = {
  analyze: { kind: 'acquire', run: runAnalyze },
  site_setup: { kind: 'acquire', run: runSiteSetup },
  finalize: { kind: 'acquire', run: runFinalize },
  change_intel: { kind: 'acquire', run: runChangeIntel },
  link_metrics: { kind: 'acquire', run: runLinkMetrics },
  architecture: { kind: 'acquire', run: runArchitecture },
};
const logger = getLogger('app.workers.site_health_worker');

const exceptWorkspaces =
  (workspaceIds: readonly string[]): ClaimFilter =>
  (column) =>
    sql<boolean>`${column('workspace_id')} not in (${sql.join(workspaceIds)})`;

class WorkspaceSlots {
  readonly #held = new Map<string, number>();
  readonly #share: number;
  constructor(share: number) {
    this.#share = share;
  }
  #of(workspaceId: string) {
    return this.#held.get(workspaceId) ?? 0;
  }
  take(workspaceId: string) {
    this.#held.set(workspaceId, this.#of(workspaceId) + 1);
  }
  free(workspaceId: string) {
    const held = this.#of(workspaceId) - 1;
    if (held > 0) this.#held.set(workspaceId, held);
    else this.#held.delete(workspaceId);
  }
  full() {
    return [...this.#held].flatMap(([id, held]) => (held >= this.#share ? [id] : []));
  }
  next(buffer: { task: SiteTask; at: number }[]) {
    let chosen = -1;
    let fewest = this.#share;
    for (const [index, { task }] of buffer.entries()) {
      const held = this.#of(task.workspace_id);
      if (held >= fewest) continue;
      chosen = index;
      fewest = held;
    }
    return chosen < 0 ? undefined : buffer.splice(chosen, 1)[0];
  }
}

export class SiteHealthWorker {
  readonly db: Database;
  readonly owner: string;
  readonly settings: ReturnType<typeof siteWorkerSettings>;
  readonly queue: TaskQueue<'site_crawl_tasks'>;
  readonly fetcher: SitePageFetcher;
  readonly mapSite: (workspaceId: string) => MapSite;
  readonly #work: Readonly<Record<string, SiteTaskWork>>;
  readonly taskScope?: { workspaceId: string; crawlId: string };
  readonly #where?: ClaimFilter;
  readonly signal?: AbortSignal;
  readonly #suspects?: Suspects;
  readonly #cadence: CrawlCadences;
  readonly #upkeeps: boolean;
  #upkeep: Promise<void> | null = null;
  #reclaimedSinceClaim = 0;
  readonly #upkeepFailures: unknown[] = [];
  #nextRecovery = 0;
  #nextMaintenance = 0;
  #nextUrlListPrune = 0;
  readonly #reconciles = new Map<string, Promise<void>>();
  readonly #pagesRunning = new Map<string, number>();
  constructor(
    db: Database,
    options: {
      owner?: string;
      settings?: ReturnType<typeof siteWorkerSettings>;
      executors?: Readonly<Record<string, TransactionRun>>;
      fetcher?: SitePageFetcher;
      mapSite?: (workspaceId: string) => MapSite;
      taskScope?: { workspaceId: string; crawlId: string };
      signal?: AbortSignal;
      suspects?: Suspects;
      leaseDb?: Database;
      upkeep?: boolean;
    } = {},
  ) {
    this.db = db;
    this.taskScope = options.taskScope;
    if (options.taskScope) {
      const { workspaceId, crawlId } = options.taskScope;
      this.#where = (column) =>
        sql<boolean>`${column('workspace_id')} = ${workspaceId} and ${column('crawl_id')} = ${crawlId}`;
    }
    this.signal = options.signal;
    this.#suspects = options.suspects;
    this.#upkeeps = options.upkeep ?? true;
    this.owner = options.owner ?? `site-worker-ts-${randomUUID().slice(0, 12)}`;
    this.settings = options.settings ?? siteWorkerSettings();
    this.queue = new TaskQueue(db, SITE_HEALTH_LANE, {
      leaseTtlSeconds: this.settings.lease,
      leaseDb: options.leaseDb,
    });
    this.#cadence = crawlCadences(this.settings.scoreRefresh);
    // One fetcher for the worker: robots caching and per-host pacing span every task.
    this.fetcher = options.fetcher ?? new SitePageFetcher(db);
    this.mapSite =
      options.mapSite ??
      ((workspaceId) =>
        urlMap({
          authorize: (url) => authorizeAcquisition(db, url),
          meter: meterFor(db, workspaceId),
        }));
    const replaced = Object.entries(options.executors ?? {}).map(
      ([kind, run]): [string, SiteTaskWork] => [kind, { kind: 'transaction', run }],
    );
    this.#work = { ...WORK, ...Object.fromEntries(replaced) };
  }
  async runOnce(limit = this.settings.concurrency, canAdmit: () => boolean = () => true) {
    return this.#withUpkeep(async () =>
      canAdmit() ? this.#claimAndExecute(limit, { refillWhile: () => false, share: limit }) : 0,
    );
  }
  async drain(
    limit = this.settings.concurrency,
    canAdmit: () => boolean = () => true,
    peersDue?: PeersDue,
  ) {
    return this.#withUpkeep(async () =>
      canAdmit() ? this.#claimAndExecute(limit, { refillWhile: canAdmit, peersDue }) : 0,
    );
  }
  async #claimAndExecute(
    limit: number,
    options: { refillWhile: () => boolean; peersDue?: PeersDue; share?: number },
  ) {
    const share = options.share ?? (this.taskScope ? limit : Math.max(1, limit - 1));
    const slots = new WorkspaceSlots(share);
    let othersCheckedAt = -Infinity;
    let isDry = false;
    const windowMs = this.settings.claimWindow * 1000;
    let windowEnd = performance.now() + windowMs;
    const refill = async () => {
      if (!options.refillWhile() || this.signal?.aborted) return false;
      if (performance.now() < windowEnd) return true;
      if (!options.peersDue || (await this.#peersDue(options.peersDue))) return false;
      windowEnd = performance.now() + windowMs;
      return options.refillWhile() && !this.signal?.aborted;
    };
    const inFlight = new Set<Promise<void>>();
    const failures: unknown[] = [];
    const buffer: { task: SiteTask; at: number }[] = [];
    const { lease, heartbeat, poll } = this.settings;
    const pollMs = Math.max(50, poll * 1000);
    const freshMs = Math.max(lease - 2 * heartbeat, heartbeat) * 1000;
    let started = 0;
    const start = (task: SiteTask) => {
      started++;
      slots.take(task.workspace_id);
      const running: Promise<void> = this.#settle(task)
        .then(() => undefined)
        .catch((error: unknown) => {
          failures.push(error);
        })
        .finally(() => {
          inFlight.delete(running);
          slots.free(task.workspace_id);
        });
      inFlight.add(running);
    };
    const fill = async () => {
      const batch = options.refillWhile() ? 2 * limit : limit;
      const room = limit - inFlight.size;
      const full = slots.full();
      if (full.length && performance.now() - othersCheckedAt < pollMs - 1) return false;
      if (full.length) othersCheckedAt = performance.now();
      try {
        if (isDry && !full.length && !(await this.#hasDueWork())) return false;
        const tasks = await this.queue.claim({
          owner: this.owner,
          kinds: policy.site_health.ts_owned_task_kinds,
          limit: Math.max(room, batch - inFlight.size - buffer.length),
          where: full.length ? exceptWorkspaces(full) : this.#where,
          suspects: this.#suspects,
        });
        const at = performance.now();
        buffer.push(...tasks.map((task) => ({ task, at })));
        isDry = !tasks.length;
        return tasks.length > 0;
      } catch (error) {
        failures.push(error);
        return false;
      }
    };
    const handBack = async (held: { task: SiteTask }[]) => {
      try {
        await this.#release(held.map((entry) => entry.task));
      } catch (error) {
        failures.push(error);
      }
    };
    const aged = () => {
      const now = performance.now();
      const fresh = buffer.findIndex((held) => now - held.at < freshMs);
      return buffer.splice(0, fresh < 0 ? buffer.length : fresh);
    };
    const claim = async () => {
      const stale = aged();
      while (inFlight.size < limit) {
        const next = slots.next(buffer) ?? ((await fill()) ? slots.next(buffer) : undefined);
        if (!next) break;
        start(next.task);
      }
      await handBack(stale);
    };
    const settledOrDue = async () => {
      const oldest = buffer[0];
      const polls = options.refillWhile() && !this.signal?.aborted && inFlight.size < limit;
      const waitMs = Math.min(
        oldest ? Math.max(0, oldest.at + freshMs - performance.now()) : Infinity,
        polls ? pollMs : Infinity,
      );
      if (waitMs === Infinity) {
        await Promise.race(inFlight);
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const due = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      });
      try {
        await Promise.race([...inFlight, due]);
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      await claim();
      while (inFlight.size) {
        await settledOrDue(); // NOSONAR
        if (failures.length) {
          await handBack(buffer.splice(0)); // NOSONAR
          continue;
        }
        if (!inFlight.size) await this.#reconciled(); // NOSONAR
        if (await refill()) await claim(); // NOSONAR
        else await handBack(buffer.splice(0)); // NOSONAR
      }
    } finally {
      await this.#release(buffer.splice(0).map((held) => held.task));
    }
    if (failures.length) throw failures[0];
    return started;
  }
  async #release(tasks: SiteTask[]) {
    await releaseOwnedLeases(this.db, SITE_HEALTH_LANE, { owner: this.owner, tasks });
  }
  async #peersDue(peersDue: PeersDue) {
    try {
      return await peersDue();
    } catch (error) {
      logger.exception('site health peer probe failed', error);
      return true;
    }
  }
  async #hasDueWork() {
    const due = await this.nextDue();
    return due !== null && due.getTime() <= Date.now();
  }
  nextDue(): Promise<Date | null> {
    const scope = this.taskScope;
    const filters = [
      ...(scope
        ? [sql<boolean>`workspace_id = ${scope.workspaceId} and crawl_id = ${scope.crawlId}`]
        : []),
      ...(this.#suspects ? [suspectFilter(this.#suspects)(sql.ref)] : []),
    ];
    return this.queue.nextDue(
      policy.site_health.ts_owned_task_kinds,
      filters.length ? sql.join(filters, sql` and `) : undefined,
    );
  }
  async #withUpkeep(body: () => Promise<number>) {
    this.#kickUpkeep();
    const timer = setInterval(() => this.#kickUpkeep(), Math.max(50, this.settings.poll * 1000));
    let result: number;
    try {
      result = await body();
    } finally {
      clearInterval(timer);
      await this.#upkeep;
      await this.#reconciled();
    }
    const [failure] = this.#upkeepFailures.splice(0);
    if (failure) throw failure;
    return result;
  }
  #kickUpkeep() {
    if (this.#upkeep || !this.#upkeeps) return;
    const now = Date.now();
    if (now < this.#nextRecovery && now < this.#nextMaintenance) return;
    this.#upkeep = this.#runUpkeep()
      .catch((error: unknown) => {
        this.#upkeepFailures.push(error);
      })
      .finally(() => {
        this.#upkeep = null;
      });
  }
  async #upkeepPass() {
    this.#kickUpkeep();
    await this.#upkeep;
    return this.#reclaimedSinceClaim;
  }
  async #runUpkeep() {
    if (Date.now() >= this.#nextRecovery) await this.recoverLeases();
    if (Date.now() >= this.#nextMaintenance) await this.#maintain();
  }
  async recoverLeases() {
    const result = await recoverExpiredLeases(
      this.db,
      this.settings.reclaimBatch,
      new Date(),
      this.taskScope,
    );
    this.#reclaimedSinceClaim += result.reclaimed;
    this.#nextRecovery =
      result.reclaimed === this.settings.reclaimBatch
        ? 0
        : Date.now() + Math.max(50, this.settings.poll * 1000);
    for (const crawl of result.failedCrawls) {
      const reconcile = () => reconcileCrawl(this.db, crawl.workspaceId, crawl.crawlId);
      await this.#guard('recovered crawl reconcile failed', reconcile); // NOSONAR
    }
    return result.reclaimed;
  }
  async #maintain() {
    const lifecycle = this.settings.lifecycle;
    try {
      if (this.taskScope) {
        const { workspaceId, crawlId } = this.taskScope;
        await this.#guard('scoped crawl reconcile failed', async () => {
          const crawl = await this.db
            .selectFrom('site_crawls')
            .select('admitted_url_count')
            .where('workspace_id', '=', workspaceId)
            .where('id', '=', crawlId)
            .executeTakeFirst();
          const pages = crawl?.admitted_url_count;
          const refreshScore = this.#cadence.score.admits(crawlId, { pages });
          await reconcileCrawl(this.db, workspaceId, crawlId, { refreshScore });
        });
        return;
      }
      await this.#guard('stalled crawl reconcile failed', () =>
        reconcileStalled(this.db, lifecycle),
      );
      await this.#guard('overdue crawl reconcile failed', () =>
        reconcileOverdue(this.db, lifecycle),
      );
      await this.#guard('cancelled crawl publication failed', () =>
        publishCancelledCrawls(this.db, lifecycle),
      );
      await this.#guard('cancelled task prune failed', () =>
        pruneSupersededCancelledTasks(this.db, lifecycle.pruneBatch),
      );
      if (Date.now() >= this.#nextUrlListPrune)
        await this.#guard('superseded URL list prune failed', () => this.#pruneUrlLists());
    } finally {
      this.#nextMaintenance = Date.now() + Math.max(50, this.settings.backstopInterval * 1000);
    }
  }
  async #pruneUrlLists() {
    const settings = this.settings.urlListPrune;
    const { pending } = await pruneSupersededUrlLists(this.db, {
      settings,
      canContinue: () => this.signal?.aborted !== true,
    });
    if (!pending) this.#nextUrlListPrune = Date.now() + settings.idleSeconds * 1000;
  }
  async #guard(message: string, body: () => Promise<unknown>) {
    try {
      await body();
    } catch (error) {
      logger.exception(message, error);
    }
  }
  async runUntilIdle(signal: AbortSignal, budgetSeconds = this.settings.drainBudget) {
    if (!Number.isFinite(budgetSeconds) || budgetSeconds <= 0)
      throw new Error('Site Health drain budget must be positive and finite');
    const deadline = performance.now() + budgetSeconds * 1000;
    const admit = () => !signal.aborted && performance.now() < deadline;
    return this.#withUpkeep(async () => {
      let total = 0;
      while (admit()) {
        this.#reclaimedSinceClaim = 0;
        const count = await this.#claimAndExecute(this.settings.concurrency, {
          refillWhile: admit,
        });
        total += count;
        if (!count && !(await this.#upkeepPass())) break; // NOSONAR
      }
      return total;
    });
  }
  async execute(claimed: SiteTask) {
    const { reconciled } = await this.#settle(claimed);
    await reconciled;
  }
  async #settle(claimed: SiteTask) {
    const kind = claimed.task_kind;
    const work: SiteTaskWork = Object.hasOwn(this.#work, kind)
      ? this.#work[kind]!
      : {
          kind: 'transaction',
          run: () => Promise.reject(new Error(`Site Health task '${kind}' has no executor`)),
        };
    const page = kind === 'analyze';
    if (page) this.#trackPage(claimed.crawl_id, 1);
    try {
      await runSiteTask(
        {
          db: this.db,
          owner: this.owner,
          queue: this.queue,
          fetcher: this.fetcher,
          mapSite: this.mapSite,
          settings: this.settings,
          cadence: this.#cadence,
          signal: this.signal,
        },
        claimed,
        work,
      );
    } finally {
      if (page) this.#trackPage(claimed.crawl_id, -1);
    }
    return { reconciled: work.kind === 'acquire' ? this.#reconcile(claimed) : Promise.resolve() };
  }
  #trackPage(crawlId: string, change: 1 | -1) {
    const running = (this.#pagesRunning.get(crawlId) ?? 0) + change;
    if (running > 0) this.#pagesRunning.set(crawlId, running);
    else this.#pagesRunning.delete(crawlId);
  }
  #reconcile(task: SiteTask) {
    const previous = this.#reconciles.get(task.crawl_id) ?? Promise.resolve();
    const next = previous.then(() =>
      this.#guard('site health crawl reconcile failed', () =>
        reconcileAfterTask(this.db, task, {
          cadence: this.#cadence,
          pagesInFlight: task.task_kind === 'analyze' && this.#pagesRunning.has(task.crawl_id),
        }),
      ),
    );
    this.#reconciles.set(task.crawl_id, next);
    void next.then(() => {
      if (this.#reconciles.get(task.crawl_id) === next) this.#reconciles.delete(task.crawl_id);
    });
    return next;
  }
  async #reconciled() {
    while (this.#reconciles.size) await Promise.all(this.#reconciles.values()); // NOSONAR
  }
}
