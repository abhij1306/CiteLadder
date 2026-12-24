import { sql } from 'kysely';

import { enqueueAlertEvaluation } from '../alerts/triggers.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { URL_LIST_REMOVAL, type REMOVAL } from './url-list.ts';
import { expectedTaskFailure, inventoryComplete } from './coverage.ts';
import type { Crawl } from './site-task.ts';
import { botBlockCounts, botBlockShareReached, failedAs } from './task-outcome.ts';

const TERMINAL_TASK = policy.task_queue.terminal;
export const LIFECYCLE_KINDS = ['site_setup', 'analyze'];
const EXCLUDED = failedAs('site_crawl_tasks', ['excluded']);
const LATEST_GENERATION = sql<boolean>`site_crawl_tasks.generation = (
  select max(latest.generation) from site_crawl_tasks latest
  where latest.crawl_id = site_crawl_tasks.crawl_id
    and latest.task_kind = site_crawl_tasks.task_kind
    and latest.url_hash = site_crawl_tasks.url_hash)`;

type Counts = {
  total: number;
  open: number;
  succeeded: number;
  cancelled: number;
  failed: number;
  excluded: number;
  expected: number;
  attempted: number;
  blocked: number;
};
const NONE: Counts = {
  total: 0,
  open: 0,
  succeeded: 0,
  cancelled: 0,
  failed: 0,
  excluded: 0,
  expected: 0,
  attempted: 0,
  blocked: 0,
};

type Summary = {
  discoverOpen: number;
  discoverFailed: number;
  analyzeOpen: number;
  analyzeTotal: number;
  analyzeSucceeded: number;
  analyzeApplicable: number;
  analyzeShortfall: number;
  botBlockStopped: boolean;
};

async function taskSummary(
  db: Database,
  crawl: Pick<Crawl, 'workspace_id' | 'id'>,
): Promise<Summary> {
  const rows = await db
    .selectFrom('site_crawl_tasks')
    .select([
      'task_kind',
      sql<number>`count(*)::int`.as('total'),
      sql<number>`count(*) filter (where status <> all(${TERMINAL_TASK}::text[]))::int`.as('open'),
      sql<number>`count(*) filter (where status = 'succeeded')::int`.as('succeeded'),
      sql<number>`count(*) filter (where status = 'cancelled')::int`.as('cancelled'),
      sql<number>`count(*) filter (where status = 'failed')::int`.as('failed'),
      sql<number>`count(*) filter (where status = 'failed' and ${EXCLUDED})::int`.as('excluded'),
      sql<number>`count(*) filter (where status = 'failed' and ${expectedTaskFailure})::int`.as(
        'expected',
      ),
      ...botBlockCounts('site_crawl_tasks'),
    ])
    .where('workspace_id', '=', crawl.workspace_id)
    .where('crawl_id', '=', crawl.id)
    .where('task_kind', 'in', LIFECYCLE_KINDS)
    .where(LATEST_GENERATION)
    .groupBy('task_kind')
    .execute();
  const kind = (name: string): Counts => rows.find((row) => row.task_kind === name) ?? NONE;
  const [setup, analyze] = [kind('site_setup'), kind('analyze')];
  return {
    discoverOpen: setup.open,
    discoverFailed: setup.failed,
    analyzeOpen: analyze.open,
    analyzeTotal: analyze.total,
    analyzeSucceeded: analyze.succeeded,
    analyzeApplicable: analyze.total - analyze.cancelled - analyze.excluded,
    analyzeShortfall: analyze.total - analyze.cancelled - analyze.succeeded - analyze.expected,
    botBlockStopped: botBlockShareReached(analyze),
  };
}

async function failedUrlCount(db: Database, crawl: Crawl) {
  const row = await db
    .selectFrom('site_crawl_tasks')
    .select(sql<number>`count(distinct url_hash)::int`.as('count'))
    .where('workspace_id', '=', crawl.workspace_id)
    .where('crawl_id', '=', crawl.id)
    .where('status', '=', 'failed')
    .where('task_kind', '=', 'analyze')
    .where('url_hash', '!=', '')
    .where(sql<boolean>`not ${EXCLUDED}`)
    .where(LATEST_GENERATION)
    .executeTakeFirstOrThrow();
  return row.count;
}

export async function analyzedPageCount(db: Database, crawl: Pick<Crawl, 'workspace_id' | 'id'>) {
  return (await taskSummary(db, crawl)).analyzeSucceeded;
}

async function refreshCounters(db: Database, crawl: Crawl, summary: Summary) {
  const observed = await db
    .selectFrom('site_url_observations')
    .select(sql<number>`count(*)::int`.as('count'))
    .where('workspace_id', '=', crawl.workspace_id)
    .where('project_id', '=', crawl.project_id)
    .where('crawl_id', '=', crawl.id)
    .executeTakeFirstOrThrow();
  crawl.failed_url_count = await failedUrlCount(db, crawl);
  crawl.analyzed_url_count = summary.analyzeSucceeded;
  crawl.admitted_url_count = Math.max(crawl.admitted_url_count, observed.count);
}

function reconcileDiscovery(crawl: Crawl, summary: Summary) {
  const discoveryFailed = crawl.discovered_url_count === 0;
  const fullyFailed =
    summary.botBlockStopped ||
    (summary.analyzeSucceeded === 0 && (discoveryFailed || summary.analyzeApplicable > 0));
  if (!summary.discoverOpen && ['pending', 'running'].includes(crawl.discovery_status))
    crawl.discovery_status = discoveryFailed ? 'failed' : 'completed';
  return {
    fullyFailed,
    discoveryPartial: summary.discoverFailed > 0 && !fullyFailed,
  };
}

async function reconcileInventory(
  db: Database,
  crawl: Crawl,
  summary: Summary,
  discoveryWasRunning: boolean,
) {
  if (summary.discoverOpen) return;
  if (!discoveryWasRunning && summary.analyzeOpen) return;
  crawl.inventory_complete = crawl.discovered_url_count > 0 && (await inventoryComplete(db, crawl));
}

function analysisOutcome(summary: Summary, fullyFailed: boolean) {
  if (summary.analyzeTotal > 0 && summary.analyzeApplicable === 0) return 'cancelled';
  if (fullyFailed) return 'failed';
  if (summary.analyzeShortfall === 0) return 'completed';
  return summary.analyzeSucceeded > 0 ? 'partially_completed' : 'failed';
}

function reconcileAnalysis(crawl: Crawl, summary: Summary, fullyFailed: boolean) {
  if (summary.analyzeTotal > 0 && crawl.analysis_status === 'pending')
    crawl.analysis_status = 'running';
  if (summary.discoverOpen || summary.analyzeOpen) return;
  if (crawl.analysis_status === 'pending') crawl.analysis_status = 'running';
  if (crawl.analysis_status === 'running')
    crawl.analysis_status = analysisOutcome(summary, fullyFailed);
}

export async function assessCrawl(db: Database, crawl: Crawl) {
  const summary = await taskSummary(db, crawl);
  await refreshCounters(db, crawl, summary);
  const discoveryWasRunning = ['pending', 'running'].includes(crawl.discovery_status);
  const { fullyFailed, discoveryPartial } = reconcileDiscovery(crawl, summary);
  await reconcileInventory(db, crawl, summary, discoveryWasRunning);
  reconcileAnalysis(crawl, summary, fullyFailed);
  const drained = !summary.discoverOpen && !summary.analyzeOpen;
  return { summary, fullyFailed, discoveryPartial, drained };
}

export type Assessment = Awaited<ReturnType<typeof assessCrawl>>;

export async function saveState(db: Database, crawl: Crawl) {
  await db
    .updateTable('site_crawls')
    .set({
      status: crawl.status,
      discovery_status: crawl.discovery_status,
      analysis_status: crawl.analysis_status,
      inventory_complete: crawl.inventory_complete,
      failed_url_count: crawl.failed_url_count,
      analyzed_url_count: crawl.analyzed_url_count,
      admitted_url_count: crawl.admitted_url_count,
      partial_reason: crawl.partial_reason,
      error_message: crawl.error_message,
      completed_at: crawl.completed_at,
      updated_at: new Date(),
    })
    .where('workspace_id', '=', crawl.workspace_id)
    .where('id', '=', crawl.id)
    .execute();
  if (crawl.status === 'failed')
    await enqueueAlertEvaluation(
      db,
      { workspaceId: crawl.workspace_id, projectId: crawl.project_id },
      { source_kind: 'site_crawl', source_id: crawl.id },
    );
}

export async function recordUrlListRemoval(
  trx: Database,
  target: Pick<Crawl, 'id' | 'workspace_id'>,
  removal: {
    state: (typeof REMOVAL)[keyof typeof REMOVAL];
    after: string | null;
    supersededBy: string;
  },
) {
  await sql`
    update site_crawls
    set site_facts = jsonb_set(site_facts, ${[URL_LIST_REMOVAL]}::text[],
      jsonb_build_object('state', ${removal.state}::text, 'after', ${removal.after}::text,
        'superseded_by', ${removal.supersededBy}::text, 'recorded_at', now()))
    where workspace_id = ${target.workspace_id}::uuid and id = ${target.id}::uuid`.execute(trx);
}
