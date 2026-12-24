/**
 * The `analyze` task: acquire one monitored page (or reuse its discover
 * artifact), extract and analyze it, and commit the evidence together with the
 * task's own outcome. Network I/O happens outside any transaction; the commit
 * re-checks lease, crawl, membership and the monitored-URL limit under the Site Health
 * lock order (runtime, membership, crawl, task) so a cancelled or lost task
 * writes nothing.
 */
import { retryAfterSeconds } from '@citeladder/contracts/retry-after';
import { isActiveCrawl } from '@citeladder/contracts/site-health';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { asyncCommit, type SiteTask } from '../queue/task-queue.ts';
import { HostBusyError } from '../web-evidence/acquisition.ts';
import { factSettings } from './analysis/facts.ts';
import { analyzePageAsync, extractFactsAsync } from './analysis/off-thread.ts';
import type { Facts } from './analysis/read-facts.ts';
import {
  writeArtifact,
  writeAttempts,
  writePageAnalysis,
  pageAnalysisInput,
  pageContextMoved,
  type AttemptOutcome,
} from './analysis-rows.ts';
import { crawlAdmit, releaseNonPage } from './frontier.ts';
import { stopBotBlockedCrawl } from './lifecycle.ts';
import { crawlRobotsHandling, isBotBlock } from './page-fetch.ts';
import type { SiteWorkerSettings } from './runtime.ts';
import {
  cancelTask,
  commitTask,
  finalFailure,
  httpError,
  lockSiteTask,
  prepareTask,
  settleTask,
  statuses,
  type Crawl,
  type SiteTaskContext,
  type TaskScope,
} from './site-task.ts';
import { canonicalIdentity } from './url-identity.ts';

const codes = policy.site_health.page_analysis.acquisition.error_codes;
const BODYLESS = new Set(policy.site_health.page_analysis.acquisition.bodyless_status_codes);
const ACTIVE_TASK = [statuses.queued, statuses.leased, statuses.running, statuses.retry_wait];

type Outcome = AttemptOutcome & {
  facts: Facts | null;
  page: Parameters<typeof writeArtifact>[3] | null;
  robotsExcluded: boolean;
  retryable: boolean;
  errorDetail: string;
  retryAfterSeconds?: number;
};

function dependencyDelay(settings: SiteWorkerSettings, waited: number) {
  const base = Math.max(0, settings.dependencyRetry);
  const backoff = base
    ? Math.min(base * 2 ** Math.min(waited / base, 16), settings.dependencyRetryMax)
    : 0;
  return Math.min(backoff, Math.max(0, settings.dependencyMaxWait - waited));
}

type GuardRows = {
  monitored: { active: boolean } | undefined;
  runtime: { id: string } | undefined;
};
async function lockGuardRows(trx: Database, crawl: Crawl, task: SiteTask): Promise<GuardRows> {
  const runtime = await trx
    .selectFrom('workspace_site_health_runtime')
    .select('id')
    .where('workspace_id', '=', crawl.workspace_id)
    .forShare()
    .executeTakeFirst();
  const monitored = await trx
    .selectFrom('monitored_site_urls')
    .select('active')
    .where('workspace_id', '=', crawl.workspace_id)
    .where('project_id', '=', crawl.project_id)
    .where('site_url_id', '=', task.site_url_id ?? '00000000-0000-0000-0000-000000000000')
    .forNoKeyUpdate()
    .executeTakeFirst();
  return { runtime, monitored };
}
/**
 * Live crawl, active membership and a resolved runtime. Every membership is
 * system-picked, and admission already spent its allowance, so a later limit
 * change never strands its analysis.
 */
function guardAllows(crawl: Crawl, rows: GuardRows) {
  return isActiveCrawl(crawl.status) && Boolean(rows.monitored?.active) && Boolean(rows.runtime);
}

async function setupPending(db: Database, crawl: Crawl, task: SiteTask) {
  if (crawl.site_facts !== null) return false;
  let rootHash = '';
  try {
    rootHash = canonicalIdentity(crawl.root_url).hash;
  } catch {
    return false;
  }
  if (task.url_hash !== rootHash) return false;
  const row = await db
    .selectFrom('site_crawl_tasks')
    .select('id')
    .where('workspace_id', '=', crawl.workspace_id)
    .where('crawl_id', '=', crawl.id)
    .where('task_kind', '=', 'site_setup')
    .where('status', 'in', ACTIVE_TASK)
    .limit(1)
    .executeTakeFirst();
  return Boolean(row);
}

async function acquire(ctx: SiteTaskContext, crawl: Crawl, task: SiteTask): Promise<Outcome> {
  const fetched = await ctx.fetcher.fetch(task.requested_url, {
    signal: ctx.signal,
    admit: crawlAdmit(crawl),
    robots: crawlRobotsHandling(crawl.configuration),
    hostWait: ctx.settings.hostWait,
  });
  const base = { facts: null, page: null, robotsExcluded: false };
  if (!fetched.ok)
    return {
      ...base,
      succeeded: false,
      errorCode: fetched.code,
      errorDetail: fetched.detail,
      retryable: fetched.retryable,
      statusCode: null,
      latencyMs: fetched.latencyMs,
      calls: fetched.calls,
    };
  const { page } = fetched;
  const failure = isBotBlock(page) ? ([codes.bot_blocked, false] as const) : httpError(page.status);
  const common = {
    statusCode: page.status,
    latencyMs: fetched.latencyMs,
    calls: fetched.calls,
    page,
    robotsExcluded: fetched.robotsExcluded,
  };
  if (failure)
    return {
      ...base,
      ...common,
      succeeded: false,
      errorCode: failure[0],
      errorDetail: '',
      retryable: failure[1],
      retryAfterSeconds: retryAfterSeconds(page.headers?.['retry-after']),
    };
  if (!BODYLESS.has(page.status)) ctx.classification.expected = true;
  const facts = await extractFactsAsync(
    page.body,
    {
      finalUrl: page.url,
      contentType: page.contentType,
      charset: page.charset,
      statusCode: page.status,
      headers: page.headers,
      httpVersion: page.httpVersion,
      ttfbMs: page.ttfbMs,
      latencyMs: fetched.latencyMs,
      wireBytes: page.wireBytes,
      decodedBytes: page.body.length,
    },
    factSettings(),
  );
  return {
    ...base,
    ...common,
    facts,
    succeeded: true,
    errorCode: '',
    errorDetail: '',
    retryable: false,
  };
}

async function persist(
  ctx: SiteTaskContext,
  claimed: SiteTask,
  scope: TaskScope,
  outcome: Outcome,
) {
  ctx.signal.throwIfAborted();
  const input =
    outcome.facts && scope.task.site_url_id
      ? await pageAnalysisInput(ctx.db, scope.crawl, {
          ...scope.task,
          site_url_id: scope.task.site_url_id,
        })
      : null;
  const result =
    input && outcome.facts ? await analyzePageAsync(outcome.facts, input.context) : null;
  await commitTask(ctx, claimed, async (trx, lock) => {
    const rows = await lockGuardRows(trx, scope.crawl, scope.task);
    const { crawl, task } = await lock('share', scope.crawl);
    if (!guardAllows(crawl, rows)) {
      await cancelTask(trx, task, ctx.owner);
      return;
    }
    let artifactId: string | null = null;
    if (outcome.facts && task.site_url_id && input && result) {
      if (await pageContextMoved(trx, crawl, input))
        return settleTask(trx, ctx, task, { kind: 'deferred', delaySeconds: 0 });
      artifactId = await writeArtifact(trx, crawl, task, outcome.page!, outcome.facts, {
        policyVersion: ctx.fetcher.settings.policyVersion,
        latencyMs: outcome.latencyMs ?? 0,
        purpose: 'analyze',
        robotsExcluded: outcome.robotsExcluded,
      });
      await writePageAnalysis(
        trx,
        crawl,
        { ...task, site_url_id: task.site_url_id },
        artifactId,
        outcome.facts,
        result,
      );
    }
    await writeAttempts(trx, crawl, task, outcome, artifactId, ctx.fetcher.settings.policyVersion);
    if (artifactId) {
      await settleTask(trx, ctx, task, { kind: 'succeeded', artifactId });
      return;
    }
    if (finalFailure(task, outcome.retryable))
      await releaseNonPage(trx, crawl, task.url_hash, outcome, { record: false });
    await settleTask(trx, ctx, task, {
      kind: 'failed',
      retryable: outcome.retryable,
      errorCode: outcome.errorCode,
      errorDetail: outcome.errorDetail,
      retryAfterSeconds: outcome.retryAfterSeconds,
    });
  });
}

async function defer(ctx: SiteTaskContext, claimed: SiteTask, delaySeconds: number) {
  await asyncCommit(ctx.db, async (trx) => {
    const held = await lockSiteTask(trx, ctx, claimed);
    if (held) await settleTask(trx, ctx, held.task, { kind: 'deferred', delaySeconds });
  });
  return null;
}

async function prepare(
  ctx: SiteTaskContext,
  claimed: SiteTask,
): Promise<{ scope: TaskScope; outcome: Outcome } | null> {
  const scope = await prepareTask(ctx, claimed);
  if (!scope) return null;
  const { crawl, task } = scope;
  const waited = Math.max(0, (Date.now() - new Date(task.created_at).getTime()) / 1000);
  if ((await setupPending(ctx.db, crawl, task)) && waited < ctx.settings.dependencyMaxWait) {
    return defer(ctx, claimed, dependencyDelay(ctx.settings, waited));
  }
  try {
    return { scope, outcome: await acquire(ctx, crawl, task) };
  } catch (error) {
    if (error instanceof HostBusyError) return defer(ctx, claimed, error.retryAfterSeconds);
    throw error;
  }
}

export async function runAnalyze(ctx: SiteTaskContext, claimed: SiteTask) {
  const prepared = await prepare(ctx, claimed);
  if (!prepared) return;
  await persist(ctx, claimed, prepared.scope, prepared.outcome);
  if (prepared.outcome.errorCode === codes.bot_blocked) await stopBotBlockedCrawl(ctx.db, claimed);
}
