import { sql } from 'kysely';
import type { RankKeywordEvidence } from '@citeladder/contracts/opportunity-evidence';

import type { DetectorHit } from '../analysis/opportunities/evidence.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { listMarkets } from '../projects/markets.ts';
import {
  competitorsSchema,
  latestPairs,
  sourcesUnresolved,
  type CheckRow,
} from '../rank-tracking/checks.ts';
import type { Scope } from './sources.ts';

const rt = policy.rank_tracking;
const r = policy.opportunity.opportunities.RANK_TRACKING;

export type RankSource = { revision: string };

export async function rankSource(db: Database, scope: Scope): Promise<RankSource | null> {
  const [latest, keywords] = await Promise.all([
    db
      .selectFrom('rank_checks')
      .select('id')
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom('rank_keywords')
      .select(sql<string>`count(*) filter (where stopped_at is null)`.as('active'))
      .select(sql<string>`coalesce(max(stopped_at)::text, '')`.as('stopped'))
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .executeTakeFirstOrThrow(),
  ]);
  return latest ? { revision: [latest.id, keywords.active, keywords.stopped].join(':') } : null;
}

type Keyword = { keyword: string; device: string };

const facts = (row: CheckRow) => ({
  checked_at: row.checked_at.toISOString(),
  position: row.position,
  url: row.url,
  aio_cited: sourcesUnresolved(row) ? null : row.aio_cited,
});

const inTop = (position: number | null) => position !== null && position <= rt.top_position;

function hit(
  rule: string,
  pair: {
    latest: CheckRow;
    previous: CheckRow;
    keyword: Keyword;
    market: RankKeywordEvidence['market'];
  },
  url: string | null,
): DetectorHit {
  const { latest, previous, keyword } = pair;
  const evidence = {
    keyword_id: latest.keyword_id,
    keyword: keyword.keyword,
    market: pair.market,
    device: keyword.device === 'mobile' ? 'mobile' : 'desktop',
    top_position: rt.top_position,
    previous: facts(previous),
    latest: facts(latest),
    competitors: competitorsSchema
      .parse(latest.competitor_positions)
      .map(({ name, position, url: page }) => ({ name, position, url: page })),
    statement:
      'Positions are what Google showed CiteLadder at each check, for one market and device.',
  } satisfies RankKeywordEvidence;
  return {
    rule_id: rule,
    target: { kind: 'rank_keyword', keyword_id: latest.keyword_id, keyword: keyword.keyword, url },
    evidence,
    source_analysis_ids: [],
    source_issue_ids: [],
    source_metric_ids: [previous.id, latest.id],
    value_factor: r.VALUE_FACTOR,
    gap_factor: r.GAP_FACTOR,
  };
}

const lostCitation = (previous: CheckRow, latest: CheckRow) =>
  previous.aio_cited === true && latest.aio_cited !== true && !sourcesUnresolved(latest);

export async function rankHits(db: Database, scope: Scope, source: RankSource | null) {
  if (source === null) return { hits: [], limitations: [] };
  const [pairs, keywords, markets] = await Promise.all([
    latestPairs(db, scope, { observedOnly: true }),
    db
      .selectFrom('rank_keywords')
      .select(['id', 'keyword', 'market_id', 'device'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('stopped_at', 'is', null)
      .orderBy('id')
      .execute(),
    listMarkets(db, scope),
  ]);
  const marketOf = new Map(markets.map((market) => [market.id, market]));
  const hits: DetectorHit[] = [];
  for (const keyword of keywords) {
    const [latest, previous] = pairs.get(keyword.id) ?? [];
    const found = marketOf.get(keyword.market_id);
    if (latest?.outcome !== 'observed' || previous?.outcome !== 'observed' || !found) continue;
    const pair = {
      latest,
      previous,
      keyword,
      market: { country_code: found.country_code, language_code: found.language_code },
    };
    if (inTop(previous.position) && !inTop(latest.position))
      hits.push(hit(r.RULE_DROPPED, pair, previous.url));
    if (lostCitation(previous, latest))
      hits.push(hit(r.RULE_AIO_LOST, pair, previous.aio_cited_url));
  }
  const kept = hits.slice(0, rt.max_hits_per_refresh);
  return {
    hits: kept,
    limitations:
      kept.length < hits.length
        ? [`Rank tracking found ${hits.length} drops; the first ${kept.length} became Actions.`]
        : [],
  };
}
