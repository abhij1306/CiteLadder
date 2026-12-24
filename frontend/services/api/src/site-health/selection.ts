import { ACTIVE_CRAWL_STATUSES } from '@citeladder/contracts/site-health';
import { notFound } from '../errors.ts';
import type { Database } from '../db/database.ts';
import { admissionRuntime, createPageRerunCrawl } from './planner.ts';
import { withCrawlStart } from './crawl-budgets.ts';
import { crawlRequest } from './crawl-request.ts';
import { controls, crawlError } from './planner-policy.ts';
import { lockTrackedSet } from './tracked-set.ts';
import { canonicalIdentity } from './url-identity.ts';

async function lockControlScope(db: Database, workspaceId: string, projectId: string) {
  const project = await db
    .selectFrom('projects')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', projectId)
    .where('deletion_requested_at', 'is', null)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!project) throw notFound('Project');
  const active = db
    .selectFrom('site_crawls')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('project_id', '=', projectId)
    .where('status', 'in', ACTIVE_CRAWL_STATUSES)
    .orderBy('created_at', 'desc');
  if (await active.executeTakeFirst())
    crawlError(
      'A crawl is already running for this project. Try again when it ends.',
      'crawl_already_active',
      409,
    );
  const runtime = await admissionRuntime(db, workspaceId);
  await lockTrackedSet(db, workspaceId, projectId);
  const crawl = await active.forNoKeyUpdate().executeTakeFirst();
  const profile = await db
    .selectFrom('site_health_profiles')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('project_id', '=', projectId)
    .forUpdate()
    .executeTakeFirst();
  if (!profile) crawlError('Site Health profile not found', 'invalid_selection');
  return { crawl, runtime, profile };
}

const notTracked = () =>
  crawlError(
    'This page is not in the tracked set, so it cannot be crawled on its own',
    'rerun_not_allowed',
    409,
  );

export async function trackedPage(
  db: Database,
  scope: Readonly<{ workspaceId: string; projectId: string; url: string }>,
) {
  const project = await db
    .selectFrom('projects')
    .select('website_url')
    .where('workspace_id', '=', scope.workspaceId)
    .where('id', '=', scope.projectId)
    .where('deletion_requested_at', 'is', null)
    .executeTakeFirst();
  if (!project) throw notFound('Project');
  let hash: string;
  try {
    hash = canonicalIdentity(scope.url, project.website_url || undefined).hash;
  } catch {
    return notTracked();
  }
  const page = await db
    .selectFrom('site_urls as u')
    .innerJoin('monitored_site_urls as m', (join) =>
      join
        .onRef('m.site_url_id', '=', 'u.id')
        .onRef('m.workspace_id', '=', 'u.workspace_id')
        .onRef('m.project_id', '=', 'u.project_id'),
    )
    .select(['u.id', 'u.normalized_url'])
    .where('u.workspace_id', '=', scope.workspaceId)
    .where('u.project_id', '=', scope.projectId)
    .where('u.url_hash', '=', hash)
    .where('m.active', '=', true)
    .executeTakeFirst();
  return page ?? notTracked();
}

export async function pageRerun(
  db: Database,
  workspaceId: string,
  { crawlId, siteUrlId }: Readonly<{ crawlId: string; siteUrlId: string }>,
) {
  const row = await db
    .selectFrom('site_crawl_tasks as task')
    .innerJoin('site_crawls as crawl', 'crawl.id', 'task.crawl_id')
    .select(['task.id', 'crawl.analysis_status'])
    .where('task.workspace_id', '=', workspaceId)
    .where('task.crawl_id', '=', crawlId)
    .where('task.site_url_id', '=', siteUrlId)
    .where('task.task_kind', '=', 'analyze')
    .executeTakeFirstOrThrow();
  return {
    crawl_id: crawlId,
    site_url_id: siteUrlId,
    task_id: row.id,
    analysis_status: row.analysis_status,
  };
}

export async function rerunPage(
  db: Database,
  workspaceId: string,
  projectId: string,
  siteUrlId: string,
) {
  const crawl = await rerunTrackedPages(db, workspaceId, projectId, (tracked) =>
    tracked.includes(siteUrlId) ? [siteUrlId] : notTracked(),
  );
  return pageRerun(db, workspaceId, { crawlId: crawl.id, siteUrlId });
}

export async function rerunTrackedPages(
  db: Database,
  workspaceId: string,
  projectId: string,
  pick: (tracked: readonly string[]) => readonly string[],
) {
  const scope = await lockControlScope(db, workspaceId, projectId);
  if (scope.crawl)
    crawlError(
      'A crawl is already running for this project. Try again when it ends.',
      'crawl_already_active',
      409,
    );
  const members = await db
    .selectFrom('monitored_site_urls')
    .select('site_url_id')
    .where('workspace_id', '=', workspaceId)
    .where('project_id', '=', projectId)
    .where('active', '=', true)
    .execute();
  const chosen = new Set(pick(members.map((row) => row.site_url_id)));
  if (scope.runtime.monitored_url_limit <= 0)
    crawlError(
      'Page analysis is disabled: SITE_HEALTH_MONITORED_URL_LIMIT is 0',
      'monitoring_not_allowed',
      403,
    );
  const urls = chosen.size
    ? await db
        .selectFrom('site_urls')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('project_id', '=', projectId)
        .where('id', 'in', [...chosen])
        .orderBy('normalized_url')
        .orderBy('id')
        .execute()
    : [];
  const [first, ...rest] = urls;
  if (!first || urls.length !== chosen.size)
    crawlError('Site URL not found in this project', 'invalid_selection');
  const { robots, robotsDecision } = controls(await crawlRequest(db, workspaceId, projectId));
  return withCrawlStart(db, { workspaceId, kind: 'page' }, () =>
    createPageRerunCrawl(
      db,
      workspaceId,
      projectId,
      scope.profile,
      [first, ...rest],
      scope.runtime,
      { robots, robotsDecision },
    ),
  );
}
