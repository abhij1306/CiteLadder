import {
  rankHistorySchema,
  rankKeywordsAddedSchema,
  rankKeywordsAddRequestSchema,
  rankKeywordsImportRequestSchema,
  rankRunSchema,
  rankScheduleRequestSchema,
  rankTrackingSchema,
} from '@citeladder/contracts/rank-tracking';
import { z } from 'zod';

import { readBody } from '../http/body.ts';
import { addKeywords, importKeywords, stopKeyword } from '../rank-tracking/keywords.ts';
import { rankHistory, rankTracking } from '../rank-tracking/reads.ts';
import { rankRun, runRankCheck, setRankSchedule } from '../rank-tracking/runs.ts';
import { startHeaders, startOnce } from '../public-api/idempotency.ts';
import {
  defineDeleteRoute,
  defineGetRoute,
  definePostRoute,
  definePutRoute,
  projectScopeOf,
} from './define.ts';

const family = 'rank-tracking';
const root = '/api/v1/projects/{project_id}/rank-tracking';
const uuid = { scalar: { kind: 'uuid' }, required: true } as const;
const projectPath = { project_id: uuid } as const;
const keywordPath = { ...projectPath, keyword_id: uuid } as const;
const activeProject = { family, authorize: 'active-project' } as const;

export const rankTrackingRoutes = [
  defineGetRoute({
    family,
    authorize: 'project',
    exposure: 'both',
    path: root,
    params: { path: projectPath, query: {} },
    response: rankTrackingSchema,
    handle: ({ c, db }, { path }) => rankTracking(db, projectScopeOf(c, path.project_id)),
  }),
  defineGetRoute({
    family,
    authorize: 'project',
    exposure: 'both',
    path: `${root}/keywords/{keyword_id}`,
    params: { path: keywordPath, query: {} },
    response: rankHistorySchema,
    handle: ({ c, db }, { path }) =>
      rankHistory(db, { ...projectScopeOf(c, path.project_id), keywordId: path.keyword_id }),
  }),
  definePostRoute({
    ...activeProject,
    path: `${root}/keywords`,
    capability: 'write',
    params: { path: projectPath, query: {} },
    body: rankKeywordsAddRequestSchema,
    response: rankKeywordsAddedSchema,
    async handle({ c, db }, { path }) {
      const input = await readBody(c, rankKeywordsAddRequestSchema);
      return addKeywords(db, projectScopeOf(c, path.project_id), {
        ...input,
        userId: c.get('user').id,
      });
    },
  }),
  definePostRoute({
    ...activeProject,
    path: `${root}/keywords/import`,
    capability: 'write',
    params: { path: projectPath, query: {} },
    body: rankKeywordsImportRequestSchema,
    response: rankKeywordsAddedSchema,
    async handle({ c, db }, { path }) {
      const input = await readBody(c, rankKeywordsImportRequestSchema);
      return importKeywords(db, projectScopeOf(c, path.project_id), {
        ...input,
        userId: c.get('user').id,
      });
    },
  }),
  defineDeleteRoute({
    ...activeProject,
    path: `${root}/keywords/{keyword_id}`,
    capability: 'write',
    params: { path: keywordPath, query: {} },
    handle: ({ c, db }, { path }) =>
      stopKeyword(db, projectScopeOf(c, path.project_id), path.keyword_id),
  }),
  definePostRoute({
    ...activeProject,
    path: `${root}/runs`,
    capability: 'run',
    status: 201,
    params: { path: projectPath, query: {} },
    headers: startHeaders,
    response: rankRunSchema,
    async handle({ c, db }, { path }) {
      const scope = projectScopeOf(c, path.project_id);
      const once = startOnce(db, c);
      const ids = await once(async (trx) => (await runRankCheck(trx, scope)).audit_ids);
      return rankRun(db, scope, ids);
    },
  }),
  definePutRoute({
    ...activeProject,
    path: `${root}/schedule`,
    capability: 'write',
    params: { path: projectPath, query: {} },
    body: rankScheduleRequestSchema,
    response: z.null(),
    async handle({ c, db }, { path }) {
      const input = await readBody(c, rankScheduleRequestSchema);
      await setRankSchedule(db, projectScopeOf(c, path.project_id), input.cadence);
      return null;
    },
  }),
];
