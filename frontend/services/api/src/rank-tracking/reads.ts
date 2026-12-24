import {
  rankCadenceSchema,
  rankDeviceSchema,
  type RankCheck,
  type RankHistory,
  type RankSummary,
  type RankTracking,
  type RankTrendPoint,
} from '@citeladder/contracts/rank-tracking';
import { sql } from 'kysely';

import { DAY_MS } from '../calendar-days.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { notFound } from '../errors.ts';
import type { ProjectScope as Scope } from '../projects/brand-profile.ts';
import { listMarkets } from '../projects/markets.ts';
import { CHECK_COLUMNS, checkView, latestPairs } from './checks.ts';
import { activeKeywords, rankKeywords } from './keywords.ts';
import { rankRunning, rankSchedules } from './runs.ts';

const rt = policy.rank_tracking;
const NOT_RUN: RankCheck = { kind: 'not_run' };

function trendOf(db: Database, scope: Scope & { keywordId?: string }, since: Date) {
  return db
    .selectFrom((eb) =>
      eb
        .selectFrom('rank_checks')
        .distinctOn(['keyword_id', sql`(checked_at at time zone 'UTC')::date`])
        .select(['keyword_id', 'outcome', 'position'])
        .select(
          sql<string>`to_char((checked_at at time zone 'UTC')::date, 'YYYY-MM-DD')`.as('date'),
        )
        .where('workspace_id', '=', scope.workspaceId)
        .where('project_id', '=', scope.projectId)
        .$if(scope.keywordId !== undefined, (query) =>
          query.where('keyword_id', '=', scope.keywordId ?? ''),
        )
        .$if(scope.keywordId === undefined, (query) =>
          query.where('keyword_id', 'in', activeKeywords(db, scope).select('id')),
        )
        .where('checked_at', '>=', since)
        .orderBy('keyword_id')
        .orderBy(sql`(checked_at at time zone 'UTC')::date`)
        .orderBy('checked_at', 'desc')
        .orderBy('id', 'desc')
        .as('daily'),
    )
    .select('date')
    .select(sql<string>`count(*) filter (where outcome = 'observed')`.as('checked'))
    .select(sql<string>`count(position)`.as('ranked'))
    .select(sql<string | null>`avg(position)`.as('average_position'))
    .groupBy('date')
    .orderBy('date')
    .execute();
}

const trendView = (rows: Awaited<ReturnType<typeof trendOf>>): RankTrendPoint[] =>
  rows.map((row) => ({
    date: row.date,
    checked: Number(row.checked),
    ranked: Number(row.ranked),
    average_position:
      row.average_position === null ? null : Math.round(Number(row.average_position) * 10) / 10,
  }));

function summarize(latest: readonly RankCheck[]): RankSummary {
  const observed = latest.flatMap((check) => (check.kind === 'observed' ? [check] : []));
  const positions = observed.flatMap((check) => (check.position === null ? [] : [check.position]));
  return {
    tracked: latest.length,
    not_run: latest.filter((check) => check.kind === 'not_run').length,
    failed: latest.filter((check) => check.kind === 'failed').length,
    observed: observed.length,
    ranked: positions.length,
    in_top: positions.filter((position) => position <= rt.top_position).length,
    aio_shown: observed.filter((check) => check.aio.kind !== 'absent').length,
    aio_cited: observed.filter((check) => check.aio.kind === 'cited').length,
    aio_unresolved: observed.filter((check) => check.aio.kind === 'unresolved').length,
    average_position: positions.length
      ? Math.round((positions.reduce((sum, value) => sum + value, 0) / positions.length) * 10) / 10
      : null,
  };
}

async function marketsOf(db: Database, scope: Scope) {
  const markets = await listMarkets(db, scope);
  const view = markets.map((market) => ({
    id: market.id,
    label: market.label,
    country_code: market.country_code,
    language_code: market.language_code,
  }));
  const byId = new Map(view.map((market) => [market.id, market]));
  return { view, byId };
}

export async function rankTracking(
  db: Database,
  scope: Scope,
  at = new Date(),
): Promise<RankTracking> {
  const [keywords, checks, markets, trend, schedule, running] = await Promise.all([
    activeKeywords(db, scope)
      .select(['id', 'keyword', 'market_id', 'device', 'created_at'])
      .orderBy('created_at')
      .orderBy('keyword_key')
      .orderBy('id')
      .execute(),
    latestPairs(db, scope),
    marketsOf(db, scope),
    trendOf(db, scope, new Date(at.getTime() - rt.trend_days * DAY_MS)),
    rankSchedules(db, scope)
      .select(['cadence', 'enabled', 'next_run_at'])
      .orderBy('created_at')
      .executeTakeFirst(),
    rankRunning(db, scope),
  ]);
  const rows = keywords.flatMap((keyword) => {
    const market = markets.byId.get(keyword.market_id);
    if (!market) return [];
    const [latest, previous] = checks.get(keyword.id) ?? [];
    return [
      {
        id: keyword.id,
        keyword: keyword.keyword,
        market,
        device: rankDeviceSchema.parse(keyword.device),
        created_at: keyword.created_at.toISOString(),
        latest: latest ? checkView(latest) : NOT_RUN,
        previous: previous ? checkView(previous) : NOT_RUN,
      },
    ];
  });
  const cadence = rankCadenceSchema.safeParse(schedule?.cadence);
  return {
    keywords: rows,
    summary: summarize(rows.map((row) => row.latest)),
    trend: trendView(trend),
    top_position: rt.top_position,
    max_keywords: rt.max_keywords,
    schedule:
      schedule && cadence.success
        ? {
            cadence: cadence.data,
            enabled: schedule.enabled,
            next_run_at: schedule.next_run_at?.toISOString() ?? null,
          }
        : null,
    running,
    markets: markets.view,
  };
}

export async function rankHistory(
  db: Database,
  scope: Scope & { keywordId: string },
  at = new Date(),
): Promise<RankHistory> {
  const since = new Date(at.getTime() - rt.history_days * DAY_MS);
  const [keyword, markets] = await Promise.all([
    rankKeywords(db, scope)
      .select(['id', 'keyword', 'market_id', 'device', 'created_at'])
      .where('id', '=', scope.keywordId)
      .executeTakeFirst(),
    marketsOf(db, scope),
  ]);
  const market = keyword ? markets.byId.get(keyword.market_id) : undefined;
  if (!keyword || !market) throw notFound('Keyword');
  const [checks, trend] = await Promise.all([
    db
      .selectFrom('rank_checks')
      .select(CHECK_COLUMNS)
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('keyword_id', '=', scope.keywordId)
      .where('checked_at', '>=', since)
      .orderBy('checked_at', 'desc')
      .orderBy('id', 'desc')
      .limit(rt.history_max_checks)
      .execute(),
    trendOf(db, scope, since),
  ]);
  return {
    keyword: {
      id: keyword.id,
      keyword: keyword.keyword,
      market,
      device: rankDeviceSchema.parse(keyword.device),
      created_at: keyword.created_at.toISOString(),
    },
    checks: checks.map(checkView),
    trend: trendView(trend),
  };
}
