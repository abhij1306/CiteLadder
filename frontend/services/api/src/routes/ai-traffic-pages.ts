import { z } from 'zod';
import {
  aiTrafficPagesSchema,
  aiTrafficUrlSchema,
  aiTrafficInsightsSchema,
} from '@citeladder/contracts/ai-traffic';
import { defineGetRoute } from './define.ts';
import { pagesExport, pagesRead, urlRead, type ExportedPage } from '../ai-traffic/pages.ts';
import { insightsRead } from '../ai-traffic/insights.ts';
import { crawlLogs } from '../config/crawl-logs.ts';
import { csvSnapshotDownload } from '../http/table-export.ts';

const root = '/api/v1/projects/{project_id}/ai-traffic';
const path = { project_id: { scalar: { kind: 'uuid' }, required: true } } as const;
const query = {
  range: { scalar: { kind: 'str' } },
  start_date: { scalar: { kind: 'date' } },
  end_date: { scalar: { kind: 'date' } },
  bot_id: { scalar: { kind: 'str', maxLength: 64 } },
  pattern: { scalar: { kind: 'str', maxLength: 64 } },
  folder: { scalar: { kind: 'str', maxLength: 2048 } },
  resource_class: { scalar: { kind: 'str', maxLength: 24 } },
  verification: { scalar: { kind: 'str', maxLength: 128 } },
  sort: { scalar: { kind: 'str', maxLength: 32 } },
  signal: { scalar: { kind: 'str', maxLength: 32 } },
  cursor: { scalar: { kind: 'str', maxLength: 4096 } },
  limit: { scalar: { kind: 'int', ge: 1, le: crawlLogs.max_page_size } },
} as const;
const base = { family: 'ai-traffic', authorize: 'project', params: { path, query } } as const;
const EXPORT_COLUMNS: Readonly<Record<string, (row: ExportedPage) => unknown>> = {
  canonical_url: (r) => r.canonical_url,
  url_hash: (r) => r.url_hash,
  folder: (r) => r.folder,
  resource_class: (r) => r.resource_class,
  search_state: (r) => r.search_clicks.state,
  search_clicks: (r) => r.search_clicks.value,
  search_impressions: (r) => r.search_impressions,
  search_position: (r) => r.search_position,
  organic_state: (r) => r.organic_sessions.state,
  organic_sessions: (r) => r.organic_sessions.value,
  crawl_state: (r) => r.crawl.state,
  requests: (r) => r.crawl.value,
  last_crawl: (r) => r.last_crawl,
  errors_4xx: (r) => r.errors_4xx,
  errors_5xx: (r) => r.errors_5xx,
  referral_state: (r) => r.referrals.state,
  sessions: (r) => r.referrals.value,
  key_events: (r) => r.key_events,
  purchase_revenue: (r) => r.purchase_revenue,
  currency_code: (r) => r.currency_code,
  citation_state: (r) => r.citations.state,
  tracked_citations: (r) => r.citations.value,
  findings_state: (r) => r.findings.state,
  open_findings: (r) => r.findings.value,
};
export const trafficPageRoutes = [
  defineGetRoute({
    ...base,
    exposure: 'both',
    path: root + '/pages',
    response: aiTrafficPagesSchema,
    async handle({ c, db }, { path, query }) {
      return pagesRead(
        db,
        { workspaceId: c.get('workspace').workspaceId, projectId: path.project_id },
        query,
      );
    },
  }),
  defineGetRoute({
    ...base,
    path: root + '/pages/export',
    raw: true,
    response: z.string().meta({ format: 'binary' }),
    async handle({ c, db }, { path, query }) {
      const scope = { workspaceId: c.get('workspace').workspaceId, projectId: path.project_id };
      return csvSnapshotDownload<ExportedPage>('ai-traffic-pages.csv', EXPORT_COLUMNS, (each) =>
        pagesExport(db, scope, { options: query, each }),
      );
    },
  }),
  defineGetRoute({
    ...base,
    path: root + '/pages/{url_hash}',
    params: {
      path: { ...path, url_hash: { scalar: { kind: 'str', maxLength: 64 }, required: true } },
      query,
    },
    response: aiTrafficUrlSchema,
    async handle({ c, db }, { path, query }) {
      return urlRead(
        db,
        { workspaceId: c.get('workspace').workspaceId, projectId: path.project_id },
        path.url_hash,
        query,
      );
    },
  }),
  defineGetRoute({
    ...base,
    path: root + '/insights',
    response: aiTrafficInsightsSchema,
    async handle({ c, db }, { path, query }) {
      return insightsRead(
        db,
        { workspaceId: c.get('workspace').workspaceId, projectId: path.project_id },
        query,
      );
    },
  }),
];
