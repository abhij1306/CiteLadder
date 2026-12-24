import { interactiveExecution } from '../config/execution.ts';
import type { SettingSource } from '../config/settings.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { interactiveSlots } from '../http/interactive-slots.ts';
import { getLogger } from '../logging.ts';
import { releaseOwnedLeases } from '../queue/recovery.ts';
import { SITE_HEALTH_LANE } from '../queue/task-queue.ts';
import { SiteHealthWorker } from '../workers/site-health-worker.ts';
import { withCrawlStart } from './crawl-budgets.ts';
import { crawlRequest } from './crawl-request.ts';
import { createCrawl } from './planner.ts';
import { siteWorkerSettings } from './runtime.ts';

export type CrawlStart = Readonly<{
  workspaceId: string;
  projectId: string;
  robots: 'respect' | 'ignore' | null | undefined;
  user: Readonly<{ id: string; email: string }>;
}>;

function robotsChoice({ robots, user }: CrawlStart): Parameters<typeof crawlRequest>[3] {
  switch (robots) {
    case undefined:
    case null:
      return null;
    case 'respect':
      return { robots: 'respect' };
    case 'ignore':
      return {
        robots: 'ignore',
        decision: { user_id: user.id, email: user.email, decided_at: new Date().toISOString() },
      };
    default: {
      const unhandled: never = robots;
      throw new Error(`Unknown robots choice: ${String(unhandled)}`);
    }
  }
}

export async function startCrawl(db: Database, settings: SettingSource, start: CrawlStart) {
  const choice = robotsChoice(start);
  return inTransaction(db, (trx) =>
    withCrawlStart(trx, { workspaceId: start.workspaceId, kind: 'full', settings }, async () =>
      createCrawl(
        trx,
        start.workspaceId,
        await crawlRequest(trx, start.workspaceId, start.projectId, choice),
      ),
    ),
  );
}

type WorkerOptions = NonNullable<ConstructorParameters<typeof SiteHealthWorker>[1]>;

export async function setUpCrawlNow(
  db: Database,
  crawl: Readonly<{ workspace_id: string; id: string }>,
  options: Readonly<{
    settings: SettingSource;
    userId: string;
    signal: AbortSignal;
    budgetMs?: number;
    worker?: Pick<WorkerOptions, 'fetcher' | 'mapSite' | 'settings'>;
  }>,
) {
  const slot = interactiveSlots.tryAcquire({
    workspaceId: crawl.workspace_id,
    userId: options.userId,
  });
  if (slot === null) return 0;
  const budgetMs = options.budgetMs ?? interactiveExecution.crawlSetupSeconds * 1000;
  const signal = AbortSignal.any([slot.signal, options.signal, AbortSignal.timeout(budgetMs)]);
  const worker = new SiteHealthWorker(db, {
    ...options.worker,
    settings: {
      ...(options.worker?.settings ?? siteWorkerSettings(options.settings)),
      setupLimits: interactiveExecution.crawlSetupLimits,
    },
    taskScope: { workspaceId: crawl.workspace_id, crawlId: crawl.id },
    signal,
  });
  try {
    return await worker.runOnce(1, () => !signal.aborted);
  } catch (error) {
    getLogger('app.site_health.crawl_start').exception('crawl_setup_inline_failed', error, {
      crawl_id: crawl.id,
    });
    return 0;
  } finally {
    await releaseOwnedLeases(db, SITE_HEALTH_LANE, { owner: worker.owner }).catch(
      (error: unknown) =>
        getLogger('app.site_health.crawl_start').exception('crawl_setup_release_failed', error, {
          crawl_id: crawl.id,
        }),
    );
    slot.release();
  }
}
