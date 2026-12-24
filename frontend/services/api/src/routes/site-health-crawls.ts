import {
  crawlBudgetsSchema,
  crawlScheduleSchema,
  issueFixesSchema,
  issueFixProgressSchema,
  issueRerunResponseSchema,
  metaSuggestionRequestResponseSchema,
  metaSuggestionsSchema,
  rerunPageResponseSchema,
  siteCrawlSchema,
  siteCrawlListPageSchema,
} from '@citeladder/contracts/site-health';
import {
  crawlScheduleUpdateRequestSchema,
  metaSuggestionGenerateRequestSchema,
} from '@citeladder/contracts/site-health-requests';
import { z } from 'zod';
import { policy } from '../config.ts';
import { ApiError } from '../errors.ts';
import { readBody } from '../http/body.ts';
import { InvalidCursorError } from '../http/keyset-cursor.ts';
import { cancelCrawl, listCrawls } from '../site-health/controls.ts';
import { crawlBudgets } from '../site-health/crawl-budgets.ts';
import { setUpCrawlNow, startCrawl } from '../site-health/crawl-start.ts';
import { readSchedule, updateSchedule } from '../site-health/schedules.ts';
import { createCrawlRequest } from '../site-health/planner-policy.ts';
import { loadCrawl, loadProjectedCrawl, rootFailure } from '../site-health/reads/crawl.ts';
import { crawlProjection } from '../site-health/reads/crawl-projection.ts';
import { requireAdmitted } from '../site-health/reads/pages.ts';
import { pageRerun, rerunPage } from '../site-health/selection.ts';
import { issueFixes, markIssueGroupFixed, rerunIssueGroup } from '../site-health/issue-fixes.ts';
import { metaSuggestions } from '../site-health/meta-suggestions.ts';
import { generateMetaSuggestions } from '../site-health/meta-suggestion-execution.ts';
import { requireProject } from '../projects/access.ts';
import { startHeaders, startOnce, startOne } from '../public-api/idempotency.ts';
import { defineGetRoute, definePostRoute, definePutRoute } from './define.ts';

const family = 'site-health-crawls';
const projectFamily = { family, authorize: 'active-project' } as const;
const uuid = { scalar: { kind: 'uuid' }, required: true } as const;
const projectPath = { project_id: uuid };
const scheduleRoot = '/api/v1/projects/{project_id}/crawl-schedule';
const siteUrlIds = z
  .string()
  .transform((value) => value.split(','))
  .pipe(z.array(z.uuid()).min(1).max(policy.site_health.reads.page_max_limit));

export function parseSiteUrlIds(value: string) {
  const parsed = siteUrlIds.safeParse(value);
  if (!parsed.success)
    throw new ApiError(422, 'site_url_ids must list page IDs', { code: 'validation_error' });
  return parsed.data;
}

export const siteHealthCrawlRoutes = [
  definePostRoute({
    family,
    path: '/api/v1/site-crawls',
    params: { path: {}, query: {} },
    headers: startHeaders,
    body: createCrawlRequest,
    response: siteCrawlSchema,
    status: 201,
    capability: 'run',
    async handle({ c, db, config }) {
      const request = await readBody(c, createCrawlRequest);
      const user = c.get('user');
      const { email } = await db
        .selectFrom('users')
        .select('email')
        .where('id', '=', user.id)
        .executeTakeFirstOrThrow();
      const workspaceId = c.get('workspace').workspaceId;
      await requireProject(db, { workspaceId, projectId: request.project_id });
      const crawlId = await startOne(db, c, (trx) =>
        startCrawl(trx, config.settings, {
          workspaceId,
          projectId: request.project_id,
          robots: request.robots,
          user: { id: user.id, email },
        }),
      );
      const crawl = { workspace_id: workspaceId, id: crawlId };
      await setUpCrawlNow(db, crawl, {
        settings: config.settings,
        userId: user.id,
        signal: c.req.raw.signal,
      });
      const current = await loadProjectedCrawl(db, workspaceId, crawl.id);
      return siteCrawlSchema.parse(await crawlProjection(db, current));
    },
  }),
  defineGetRoute({
    family,
    path: '/api/v1/site-crawls',
    params: {
      path: {},
      query: {
        project_id: { scalar: { kind: 'uuid' } },
        limit: { scalar: { kind: 'int', ge: 1, le: 200 }, default: 50 },
        cursor: { scalar: { kind: 'str' } },
      },
    },
    response: siteCrawlListPageSchema,
    async handle({ c, db }, { query }) {
      try {
        return siteCrawlListPageSchema.parse(
          await listCrawls(db, c.get('workspace').workspaceId, query),
        );
      } catch (error) {
        if (!(error instanceof InvalidCursorError)) throw error;
        throw new ApiError(400, error.message, { code: 'invalid_cursor' });
      }
    },
  }),
  definePostRoute({
    family,
    path: '/api/v1/site-crawls/{crawl_id}/cancel',
    params: { path: { crawl_id: uuid }, query: {} },
    response: siteCrawlSchema,
    capability: 'write',
    async handle({ c, db }, { path }) {
      const workspaceId = c.get('workspace').workspaceId;
      await cancelCrawl(db, workspaceId, path.crawl_id);
      const crawl = await loadProjectedCrawl(db, workspaceId, path.crawl_id);
      return siteCrawlSchema.parse(
        await crawlProjection(db, crawl, {
          failureSummary: (await rootFailure(db, crawl)).summary,
        }),
      );
    },
  }),
  defineGetRoute({
    ...projectFamily,
    path: '/api/v1/projects/{project_id}/crawl-budgets',
    params: { path: projectPath, query: {} },
    response: crawlBudgetsSchema,
    handle: ({ c, db, config }) =>
      crawlBudgets(db, c.get('workspace').workspaceId, config.settings),
  }),
  defineGetRoute({
    ...projectFamily,
    path: scheduleRoot,
    params: { path: projectPath, query: {} },
    response: crawlScheduleSchema,
    handle: ({ c, db }, { path }) =>
      readSchedule(db, c.get('workspace').workspaceId, path.project_id),
  }),
  definePutRoute({
    ...projectFamily,
    path: scheduleRoot,
    params: { path: projectPath, query: {} },
    body: crawlScheduleUpdateRequestSchema,
    response: crawlScheduleSchema,
    capability: 'write',
    async handle({ c, db }, { path }) {
      const workspaceId = c.get('workspace').workspaceId;
      const input = await readBody(c, crawlScheduleUpdateRequestSchema);
      return db
        .transaction()
        .execute((trx) => updateSchedule(trx, workspaceId, path.project_id, input));
    },
  }),
  definePostRoute({
    family,
    path: '/api/v1/site-crawls/{crawl_id}/pages/{site_url_id}/rerun',
    params: { path: { crawl_id: uuid, site_url_id: uuid }, query: {} },
    headers: startHeaders,
    response: rerunPageResponseSchema,
    status: 202,
    capability: 'run',
    async handle({ c, db }, { path }) {
      const workspaceId = c.get('workspace').workspaceId;
      const crawl = await loadCrawl(db, workspaceId, path.crawl_id);
      await requireAdmitted(db, crawl, path.site_url_id);
      const rerunId = await startOne(db, c, async (trx) => {
        const rerun = await rerunPage(trx, workspaceId, crawl.project_id, path.site_url_id);
        return { id: rerun.crawl_id };
      });
      return rerunPageResponseSchema.parse(
        await pageRerun(db, workspaceId, { crawlId: rerunId, siteUrlId: path.site_url_id }),
      );
    },
  }),
  defineGetRoute({
    family,
    path: '/api/v1/site-crawls/{crawl_id}/issue-fixes',
    params: { path: { crawl_id: uuid }, query: {} },
    response: issueFixesSchema,
    handle: ({ c, db }, { path }) => issueFixes(db, c.get('workspace').workspaceId, path.crawl_id),
  }),
  definePostRoute({
    family,
    path: '/api/v1/site-crawls/{crawl_id}/issues/{group_id}/mark-fixed',
    params: { path: { crawl_id: uuid, group_id: uuid }, query: {} },
    response: issueFixProgressSchema,
    capability: 'write',
    handle: ({ c, db }, { path }) =>
      db
        .transaction()
        .execute((trx) =>
          markIssueGroupFixed(trx, c.get('workspace').workspaceId, path.crawl_id, path.group_id),
        ),
  }),
  definePostRoute({
    family,
    path: '/api/v1/site-crawls/{crawl_id}/issues/{group_id}/rerun',
    params: { path: { crawl_id: uuid, group_id: uuid }, query: {} },
    headers: startHeaders,
    response: issueRerunResponseSchema,
    status: 202,
    capability: 'run',
    async handle({ c, db }, { path }) {
      const { workspaceId } = c.get('workspace');
      const rerunId = await startOne(db, c, async (trx) => {
        const rerun = await rerunIssueGroup(trx, workspaceId, path.crawl_id, path.group_id);
        return { id: rerun.crawl_id };
      });
      const rerun = await loadCrawl(db, workspaceId, rerunId);
      return { crawl_id: rerun.id, page_count: rerun.admitted_url_count };
    },
  }),
  defineGetRoute({
    family,
    path: '/api/v1/site-crawls/{crawl_id}/issues/{group_id}/meta-suggestions',
    params: {
      path: { crawl_id: uuid, group_id: uuid },
      query: { site_url_ids: { scalar: { kind: 'str' } } },
    },
    response: metaSuggestionsSchema,
    handle: ({ c, db }, { path, query }) =>
      metaSuggestions(db, {
        workspaceId: c.get('workspace').workspaceId,
        crawlId: path.crawl_id,
        groupId: path.group_id,
        siteUrlIds: query.site_url_ids ? parseSiteUrlIds(query.site_url_ids) : [],
      }),
  }),
  definePostRoute({
    family,
    path: '/api/v1/site-crawls/{crawl_id}/issues/{group_id}/meta-suggestions',
    params: { path: { crawl_id: uuid, group_id: uuid }, query: {} },
    headers: startHeaders,
    body: metaSuggestionGenerateRequestSchema,
    response: metaSuggestionRequestResponseSchema,
    status: 202,
    capability: 'run',
    async handle({ c, db, config }, { path }) {
      const request = await readBody(c, metaSuggestionGenerateRequestSchema);
      return generateMetaSuggestions(db, {
        workspaceId: c.get('workspace').workspaceId,
        crawlId: path.crawl_id,
        groupId: path.group_id,
        userId: c.get('user').id,
        request,
        once: startOnce(db, c),
        config,
        signal: c.req.raw.signal,
      });
    },
  }),
];
