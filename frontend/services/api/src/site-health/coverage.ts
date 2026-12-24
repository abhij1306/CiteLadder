import { sql } from 'kysely';
import { policy } from '../config.ts';
import { readWithoutRowLoops, type Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import { compareText } from '../text-order.ts';
import type { Crawl } from './site-task.ts';
import { failedAs } from './task-outcome.ts';
import { withFoundByKind } from './url-list.ts';
import { kindPriority } from './url-admission.ts';

export type CoverageSignals = {
  cancelled: boolean;
  discoveryStatus: string;
  requestedPageLimit: number;
  admittedUrlCount: number;
  observationCount: number;
  analyzedUrlCount: number;
  failedUrlCount: number;
  /** This crawl's automatic analysis allowance (the monitored-URL limit); null when none was recorded. */
  automaticLimit: number | null;
  valueKinds?: ValueKindCoverage[];
  sitemap?: {
    discovered: number;
    limitReached: boolean;
    unreadDocuments: number;
    tracked: number;
    documents: number;
  } | null;
  map?: {
    failed: boolean;
    partial: boolean;
    discovered: number;
    tracked: number;
    documents: number;
  } | null;
};
export type ValueKindCoverage = { kind: string; found: number; analyzed: number };

function partialReasons({ sitemap, map, cancelled }: CoverageSignals) {
  if (!sitemap && !map) return ['discovery_bounded_or_stopped'];
  const reasons = new Set<string>();
  const add = (reason: string, when: boolean) => {
    if (when) reasons.add(reason);
  };
  if (sitemap) {
    add('sitemap_limit_reached', sitemap.limitReached);
    add('sitemap_documents_unread', sitemap.unreadDocuments > 0);
    add('tracked_pages_below_site', sitemap.tracked + sitemap.documents < sitemap.discovered);
    add('discovery_bounded_or_stopped', cancelled);
  }
  if (map) {
    add('url_map_failed', map.failed);
    add('url_map_partial', map.partial);
    add('tracked_pages_below_site', map.tracked + map.documents < map.discovered);
    add('discovery_bounded_or_stopped', cancelled);
  }
  return [...reasons];
}

function unknownReasons(signals: CoverageSignals) {
  const reasons: string[] = [];
  if (!signals.observationCount) reasons.push('no_observed_urls');
  if (signals.discoveryStatus !== 'completed') reasons.push('discovery_not_completed');
  return reasons;
}

export function assessCoverage(signals: CoverageSignals) {
  const partial = partialReasons(signals);
  const unknown = partial.length ? [] : unknownReasons(signals);
  let state = 'complete';
  if (partial.length) state = 'partial';
  else if (unknown.length) state = 'unknown';
  const exhausted = signals.sitemap ? 'sitemap_exhausted' : 'url_map_exhausted';
  const reasons = state === 'complete' ? [exhausted] : [...partial, ...unknown];
  return {
    state,
    evidence: {
      reasons,
      requested_page_limit: signals.requestedPageLimit,
      admitted_url_count: signals.admittedUrlCount,
      observation_count: signals.observationCount,
      analyzed_url_count: signals.analyzedUrlCount,
      failed_url_count: signals.failedUrlCount,
      automatic_limit: signals.automaticLimit,
      value_kinds: signals.valueKinds ?? [],
      sitemap: signals.sitemap ?? null,
      url_map: signals.map ?? null,
    },
  };
}

function allowance(value: unknown) {
  if (value === undefined || value === null || value === '') return null;
  const limit = Number(value);
  return Number.isFinite(limit) && limit >= 0 ? limit : null;
}

const EXPECTED_KINDS: readonly string[] = policy.site_health.crawl.coverage_expected_value_kinds;

function observedByKind(db: Database, crawl: Crawl) {
  return db
    .selectFrom('site_url_observations as o')
    .leftJoin('site_page_analyses as a', (join) =>
      join
        .onRef('a.site_url_id', '=', 'o.site_url_id')
        .onRef('a.workspace_id', '=', 'o.workspace_id')
        .on('a.crawl_id', '=', crawl.id)
        .on('a.is_current', '=', true),
    )
    .select([
      'o.value_kind as kind',
      sql<number>`count(distinct o.site_url_id)::int`.as('found'),
      sql<number>`count(distinct a.site_url_id)::int`.as('analyzed'),
    ])
    .where('o.workspace_id', '=', crawl.workspace_id)
    .where('o.crawl_id', '=', crawl.id)
    .groupBy('o.value_kind')
    .execute();
}

export async function valueKindCoverage(db: Database, crawl: Crawl): Promise<ValueKindCoverage[]> {
  const rows = await readWithoutRowLoops(db, (trx) => observedByKind(trx, crawl));
  if (!rows.length) return [];
  const found = withFoundByKind(crawl, new Map(rows.map((row) => [row.kind, row.found])));
  const analyzed = new Map(rows.map((row) => [row.kind, row.analyzed]));
  const seen = new Set(found.keys());
  return [
    ...[...found].map(([kind, count]) => ({
      kind,
      found: count,
      analyzed: analyzed.get(kind) ?? 0,
    })),
    ...EXPECTED_KINDS.filter((kind) => !seen.has(kind)).map((kind) => ({
      kind,
      found: 0,
      analyzed: 0,
    })),
  ].toSorted((a, b) => kindPriority(b.kind) - kindPriority(a.kind) || compareText(a.kind, b.kind));
}

export const expectedTaskFailure = failedAs('site_crawl_tasks', ['excluded', 'not_page', 'gone']);

export async function crawlCoverage(db: Database, crawl: Crawl) {
  return assessCoverage({
    ...(await coverageSignals(db, crawl)),
    valueKinds: await valueKindCoverage(db, crawl),
  });
}

export async function inventoryComplete(db: Database, crawl: Crawl) {
  return assessCoverage(await coverageSignals(db, crawl)).state === 'complete';
}

const analyzedUrls = (crawl: Crawl) => sql`(select t.site_url_id from site_crawl_tasks t
  where t.workspace_id = ${crawl.workspace_id} and t.crawl_id = ${crawl.id}
    and t.task_kind = 'analyze')`;

const listedDocuments = (crawl: Crawl) => sql`(select u.id from site_urls u
  where u.workspace_id = ${crawl.workspace_id} and u.project_id = ${crawl.project_id}
    and u.corpus_disposition = 'inventory_only')`;

async function sitemapCoverage(db: Database, crawl: Crawl) {
  if (crawl.sample_mode) return null;
  const sitemap = record(record(crawl.site_facts).sitemap);
  const members = await db
    .selectFrom('site_sitemap_entries as e')
    .select([
      sql<number>`count(*)::int`.as('listed'),
      sql<number>`count(*) filter (
        where e.site_url_id in ${analyzedUrls(crawl)})::int`.as('tracked'),
      sql<number>`count(*) filter (
        where e.site_url_id in ${listedDocuments(crawl)})::int`.as('documents'),
    ])
    .where('e.workspace_id', '=', crawl.workspace_id)
    .where('e.project_id', '=', crawl.project_id)
    .where('e.crawl_id', '=', crawl.id)
    .executeTakeFirstOrThrow();
  const unreadDocuments = Number(sitemap.unread_count) || 0;
  if (!members.listed && !unreadDocuments) return null;
  return {
    discovered:
      typeof sitemap.discovered_count === 'number' ? sitemap.discovered_count : members.listed,
    limitReached: sitemap.limit_reached === true,
    unreadDocuments,
    tracked: members.tracked,
    documents: members.documents,
  };
}

function mapCoverage(crawl: Crawl, listed: { tracked: number; documents: number }) {
  if (crawl.sample_mode) return null;
  const map = record(record(crawl.site_facts).url_map);
  if (map.state !== 'mapped' && map.state !== 'failed') return null;
  return {
    failed: map.state === 'failed',
    partial: map.partial === true,
    discovered: Number(map.url_count) || 0,
    ...listed,
  };
}

async function coverageSignals(db: Database, crawl: Crawl): Promise<CoverageSignals> {
  const observations = await db
    .selectFrom('site_url_observations as o')
    .select([
      sql<number>`count(*)::int`.as('count'),
      sql<number>`count(*) filter (where o.source_kind = 'map'
        and o.site_url_id in ${analyzedUrls(crawl)})::int`.as('mapTracked'),
      sql<number>`count(*) filter (where o.source_kind = 'map'
        and o.site_url_id in ${listedDocuments(crawl)})::int`.as('mapDocuments'),
    ])
    .where('o.workspace_id', '=', crawl.workspace_id)
    .where('o.project_id', '=', crawl.project_id)
    .where('o.crawl_id', '=', crawl.id)
    .executeTakeFirstOrThrow();
  const config = record(crawl.configuration);
  return {
    sitemap: await sitemapCoverage(db, crawl),
    map: mapCoverage(crawl, {
      tracked: observations.mapTracked,
      documents: observations.mapDocuments,
    }),
    cancelled: crawl.status === 'cancelled',
    discoveryStatus: crawl.discovery_status,
    requestedPageLimit: Number(crawl.discovery_requested_count || config.requested_page_limit || 0),
    admittedUrlCount: crawl.admitted_url_count,
    observationCount: observations.count,
    analyzedUrlCount: crawl.analyzed_url_count,
    failedUrlCount: crawl.failed_url_count,
    automaticLimit: allowance(config[policy.site_health.crawl.automatic_monitor_limit_key]),
  };
}
