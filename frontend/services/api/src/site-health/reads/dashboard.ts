import {
  isActiveCrawl,
  siteHealthDashboardSchema,
  TERMINAL_DISCOVERY,
} from '@citeladder/contracts/site-health';

import type { Database } from '../../db/database.ts';
import { WorkspaceScope } from '../../db/workspace-scope.ts';
import { currentSiteCrawl, dashboardCrawl, rootFailure, type Crawl } from './crawl.ts';
import { crawlCounters } from './crawl-counters.ts';
import { projectCrawl, scoreSummary } from './crawl-projection.ts';
import { crawlUrlList } from '../url-list.ts';
import { monitoredQuota } from './runtime.ts';

type Phase = 'empty' | 'discovering' | 'analyzing' | 'dashboard' | 'terminal';

export function resolvePhase(
  crawl: Crawl | null,
  summary: ReturnType<typeof scoreSummary>,
  hasMonitoredSelection: boolean,
): Phase {
  if (crawl === null) return 'empty';
  if (crawl.status === 'completed' || crawl.status === 'partially_completed') return 'dashboard';
  const scored =
    summary !== null &&
    (summary.web_fundamentals_state !== 'not_measured' ||
      summary.aeo_measurement_state !== 'not_measured');
  if (scored) return 'dashboard';
  if (crawl.status === 'failed' || crawl.status === 'cancelled') return 'terminal';
  if (hasMonitoredSelection) return 'analyzing';
  return TERMINAL_DISCOVERY.has(crawl.discovery_status) ? 'analyzing' : 'discovering';
}

async function resultBefore(db: Database, running: Crawl | null) {
  if (!running || !isActiveCrawl(running.status)) return null;
  const crawl = await currentSiteCrawl(db, running.workspace_id, running.project_id);
  return (
    crawl && {
      crawl_id: crawl.id,
      completed_at: crawl.completed_at?.toISOString() ?? null,
      score_summary: scoreSummary(crawl),
    }
  );
}

export async function dashboard(
  db: Database,
  workspaceId: string,
  projectId: string,
  crawlId: string | null,
) {
  const crawl = await dashboardCrawl(db, workspaceId, projectId, crawlId);
  const workspace = new WorkspaceScope(workspaceId);
  const [quota, details, snapshot, last] = await Promise.all([
    monitoredQuota(db, workspaceId),
    crawl
      ? Promise.all([rootFailure(db, crawl), crawlCounters(db, crawl), crawlUrlList(db, crawl)])
      : null,
    crawl
      ? workspace
          .selectFrom(db, 'site_health_snapshots')
          .select('id')
          .where('crawl_id', '=', crawl.id)
          .executeTakeFirst()
      : undefined,
    crawlId === null ? resultBefore(db, crawl) : null,
  ]);
  const summary = crawl ? scoreSummary(crawl) : null;
  const [root, counters, urlList] = details ?? [{ summary: null, errors: [] }, null, null];
  return siteHealthDashboardSchema.parse({
    project_id: projectId,
    crawl:
      crawl && counters && urlList
        ? projectCrawl(crawl, { counters, urlList }, { failureSummary: root.summary })
        : null,
    score_summary: summary,
    snapshot_id: snapshot?.id ?? null,
    phase: resolvePhase(crawl, summary, (counters?.selected ?? 0) > 0),
    quota,
    root_errors: root.errors,
    last_result: last,
  });
}
