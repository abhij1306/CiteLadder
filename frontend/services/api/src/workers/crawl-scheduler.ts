/**
 * Starts each due scheduled crawl through ordinary crawl admission
 * (`createCrawl`), so the configured limits and the one-active-crawl rule
 * apply exactly as to Run new crawl. Planning only writes
 * rows; the site-health lane fetches after the admission commits.
 */
import { randomBytes } from 'node:crypto';
import { crawlScheduleCadenceSchema } from '@citeladder/contracts/site-health';
import { policy } from '../config.ts';
import { settingValues, type SettingSource } from '../config/settings.ts';
import type { Database } from '../db/database.ts';
import { getLogger } from '../logging.ts';
import {
  claimDueLeased,
  planLeasedClaim,
  runLeasedOnce,
  type LeasedClaim,
  type LeasedPolicy,
  type LeaseWriter,
  type LeaseValues,
} from '../schedules/leased.ts';
import { createCrawl } from '../site-health/planner.ts';
import { withCrawlStart } from '../site-health/crawl-budgets.ts';
import { crawlRequest } from '../site-health/crawl-request.ts';
import { nextOccurrence } from '../site-health/schedules.ts';

export function crawlSchedulerSettings(env: SettingSource = process.env) {
  return settingValues(policy.crawl_schedules.settings, env);
}

const SKIPPED = new Set([
  'crawl_already_active',
  'site_health_fetches_exhausted',
  'site_health_crawl_budget_exhausted',
]);

const logger = getLogger('workers.crawl_scheduler');

const writeLease: LeaseWriter<LeaseValues> = (trx, target, values) =>
  trx
    .updateTable('crawl_schedules')
    .set(values)
    .where('workspace_id', 'in', target.workspaceIds)
    .where('id', 'in', target.ids)
    .execute();

export class CrawlScheduler {
  readonly db: Database;
  readonly settings: ReturnType<typeof crawlSchedulerSettings>;
  readonly owner: string;
  readonly now: () => Date;
  readonly policy: LeasedPolicy;
  constructor(
    db: Database,
    settings = crawlSchedulerSettings(),
    options: { owner?: string; now?: () => Date } = {},
  ) {
    this.db = db;
    this.settings = settings;
    this.owner = options.owner ?? `crawl-scheduler-${randomBytes(6).toString('hex')}`;
    this.now = options.now ?? (() => new Date());
    this.policy = {
      activeCode: 'crawl_already_active',
      skipped: SKIPPED,
      activeRetrySeconds: settings.active_crawl_retry_seconds,
      failureRetrySeconds: settings.failure_retry_seconds,
      maxConsecutiveFailures: settings.max_consecutive_failures,
      fallbackError: 'crawl_planning_failed',
      event: 'crawl',
      log: logger,
    };
  }

  claimDue(at: Date, limit = this.settings.claim_batch_size) {
    return claimDueLeased(
      this.db,
      { table: 'crawl_schedules', write: writeLease },
      {
        owner: this.owner,
        at,
        limit,
        leaseSeconds: this.settings.lease_ttl_seconds,
      },
    );
  }

  planClaim(claim: LeasedClaim, at = this.now()) {
    return planLeasedClaim(this.db, {
      table: 'crawl_schedules',
      write: writeLease,
      owner: this.owner,
      claim,
      at,
      policy: this.policy,
      next: (cadence) =>
        nextOccurrence(crawlScheduleCadenceSchema.parse(cadence), claim.scheduledFor, at),
      start: async (trx, schedule) => {
        const crawl = await withCrawlStart(
          trx,
          { workspaceId: schedule.workspace_id, kind: 'full' },
          async () =>
            createCrawl(
              trx,
              schedule.workspace_id,
              await crawlRequest(trx, schedule.workspace_id, schedule.project_id),
            ),
        );
        await trx
          .updateTable('crawl_schedules')
          .set({ last_crawl_id: crawl.id })
          .where('workspace_id', '=', schedule.workspace_id)
          .where('id', '=', schedule.id)
          .execute();
        return { crawl_id: crawl.id };
      },
    });
  }

  runOnce(at = this.now(), canAdmit: () => boolean = () => true) {
    return runLeasedOnce({
      batch: this.settings.claim_batch_size,
      canAdmit,
      claim: () => this.claimDue(at, 1),
      plan: (claim) => this.planClaim(claim, this.now()),
    });
  }
}
