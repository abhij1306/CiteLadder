import { sql } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import type { ProjectScope } from '../projects/brand-profile.ts';
import type { Finding } from './detail.ts';
import { ruleOn, type Rules } from './subjects.ts';

const { alerts } = policy;
const errorText = (value: string | null) => (value ?? '').slice(0, alerts.error_max_chars);

export async function crawlFindings(
  db: Database,
  scope: ProjectScope,
  input: { crawlId: string; rules: Rules },
): Promise<Finding[]> {
  const rule = ruleOn(input.rules, 'crawl_failed');
  if (!rule) return [];
  const crawl = await db
    .selectFrom('site_crawls')
    .select(['id', 'status', 'error_message'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', input.crawlId)
    .executeTakeFirst();
  if (crawl?.status !== 'failed') return [];
  return [
    {
      sourceKind: 'site_crawl',
      sourceId: crawl.id,
      dedupeKey: `crawl_failed:${crawl.id}`,
      subjectIds: [],
      detail: {
        kind: 'crawl_failed',
        crawl_id: crawl.id,
        error: errorText(crawl.error_message),
        threshold: rule.threshold,
      },
    },
  ];
}

async function stallFindings(db: Database, scope: ProjectScope, rules: Rules): Promise<Finding[]> {
  const rule = ruleOn(rules, 'log_source_stalled');
  if (!rule) return [];
  const sources = await db
    .selectFrom('crawl_log_sources')
    .select(['id', 'host', 'stall_reason', 'stalled_at'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('status', '=', 'active')
    .where('stall_reason', 'is not', null)
    .where('stalled_at', 'is not', null)
    .where(({ exists, not, selectFrom }) =>
      not(
        exists(
          selectFrom('alerts')
            .select('alerts.id')
            .where('alerts.workspace_id', '=', scope.workspaceId)
            .where('alerts.project_id', '=', scope.projectId)
            .where('alerts.rule_kind', '=', 'log_source_stalled')
            .whereRef('alerts.source_id', '=', 'crawl_log_sources.id')
            .where(
              'alerts.created_at',
              '>=',
              sql<Date>`date_trunc('day', crawl_log_sources.stalled_at, 'UTC')`,
            ),
        ),
      ),
    )
    .execute();
  return sources.flatMap(({ id, host, stall_reason: reason, stalled_at: at }) =>
    reason && at
      ? [
          {
            sourceKind: 'crawl_log_source',
            sourceId: id,
            dedupeKey: `log_source_stalled:${id}:${at.toISOString()}`,
            subjectIds: [],
            detail: {
              kind: 'log_source_stalled',
              source_name: host,
              reason,
              threshold: rule.threshold,
            },
          } satisfies Finding,
        ]
      : [],
  );
}

async function crawlerErrorFindings(
  db: Database,
  scope: ProjectScope,
  rules: Rules,
): Promise<Finding[]> {
  const rule = ruleOn(rules, 'crawler_errors');
  if (!rule) return [];
  const day = await db
    .selectFrom('bot_activity_daily')
    .select([
      sql<string>`reporting_date::text`.as('reporting_date'),
      sql<number>`sum(requests)::int`.as('requests'),
      sql<number>`(sum(requests) filter (where status_code >= ${alerts.crawler_error_status_from}))::int`.as(
        'errors',
      ),
    ])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .groupBy('reporting_date')
    .orderBy('reporting_date', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!day || day.requests < alerts.crawler_errors_min_requests) return [];
  const errors = day.errors ?? 0;
  if ((errors / day.requests) * 100 < (rule.threshold ?? 0) || errors === 0) return [];
  return [
    {
      sourceKind: 'crawl_logs',
      sourceId: scope.projectId,
      dedupeKey: `crawler_errors:${day.reporting_date}`,
      subjectIds: [],
      detail: {
        kind: 'crawler_errors',
        reporting_date: day.reporting_date,
        errors,
        requests: day.requests,
        threshold: rule.threshold,
      },
    },
  ];
}

export async function crawlLogFindings(
  db: Database,
  scope: ProjectScope,
  rules: Rules,
): Promise<Finding[]> {
  const [stalls, errors] = await Promise.all([
    stallFindings(db, scope, rules),
    crawlerErrorFindings(db, scope, rules),
  ]);
  return [...stalls, ...errors];
}
