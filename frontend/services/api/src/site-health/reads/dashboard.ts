import { siteHealthDashboardSchema, TERMINAL_DISCOVERY } from '@citeladder/contracts/site-health';

import type { Database } from '../../db/database.ts';
import { WorkspaceScope } from '../../db/workspace-scope.ts';
import { dashboardCrawl, rootFailure, type Crawl } from './crawl.ts';
import { crawlCounters } from './crawl-counters.ts';
import { projectCrawl, scoreSummary } from './crawl-projection.ts';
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

export async function dashboard(
  db: Database,
  workspaceId: string,
  projectId: string,
  crawlId: string | null,
) {
  const crawl = await dashboardCrawl(db, workspaceId, projectId, crawlId);
  const workspace = new WorkspaceScope(workspaceId);
  const [quota, details, snapshot] = await Promise.all([
    monitoredQuota(db, workspaceId, new Date()),
    crawl ? Promise.all([rootFailure(db, crawl), crawlCounters(db, crawl)]) : null,
    crawl
      ? workspace
          .selectFrom(db, 'site_health_snapshots')
          .select('id')
          .where('crawl_id', '=', crawl.id)
          .executeTakeFirst()
      : undefined,
  ]);
  const summary = crawl ? scoreSummary(crawl) : null;
  const [root, counters] = details ?? [{ summary: null, errors: [] }, null];
  return siteHealthDashboardSchema.parse({
    project_id: projectId,
    crawl:
      crawl && counters ? projectCrawl(crawl, counters, { failureSummary: root.summary }) : null,
    score_summary: summary,
    snapshot_id: snapshot?.id ?? null,
    phase: resolvePhase(crawl, summary, (counters?.selected ?? 0) > 0),
    quota,
    root_errors: root.errors,
  });
}
