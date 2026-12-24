import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import type { partitionQuality, PartitionScope } from '../integrations/partitions.ts';
import { landingPage, pathIdentity } from '../page-identity.ts';
import { dimensionParts, type ReferralClassifications } from './persisted.ts';
import { hash } from '../crypto-text.ts';
import { aiTraffic } from '../config/ai-traffic.ts';
import { policy } from '../config.ts';
import { compareText } from '../text-order.ts';

type LandingRow = Readonly<{
  id: string;
  dataset: string;
  property_ref: string;
  day: string;
  dimension_key: string;
  metrics: unknown;
}>;
export type Counts = { sessions: number; engaged_sessions: number; key_events: number };
type Landing = Counts & {
  url_hash: string;
  canonical_url: string;
  display_path: string;
  folder: string;
  resource_class: string;
  ai_source: string;
  purchase_revenue: number | null;
  source_metric_row_ids: string[];
};

export const count = (m: Record<string, unknown>, key: string) =>
  typeof m[key] === 'number' && Number.isFinite(m[key]) ? m[key] : 0;
export const emptyCounts = (): Counts => ({ sessions: 0, engaged_sessions: 0, key_events: 0 });
export type SourceCounts = Counts & {
  transactions: number;
  purchase_revenue: number;
  attributed_key_events: number;
  attributed_revenue: number;
};
export const emptySource = (): SourceCounts => ({
  ...emptyCounts(),
  transactions: 0,
  purchase_revenue: 0,
  attributed_key_events: 0,
  attributed_revenue: 0,
});
export function addCounts(target: Counts, m: Record<string, unknown>) {
  target.sessions += count(m, 'sessions');
  target.engaged_sessions += count(m, 'engagedSessions');
  target.key_events += count(m, 'keyEvents');
}

export class LandingDay {
  readonly pages = new Map<string, Landing>();
  readonly quality: Awaited<ReturnType<typeof partitionQuality>>[number];
  private readonly hosts: ReadonlySet<string>;

  constructor(quality: LandingDay['quality'], hosts: ReadonlySet<string>) {
    this.quality = quality;
    this.hosts = hosts;
  }

  add(row: LandingRow, classifications: ReferralClassifications): number {
    const [path, name = '', medium = '', host] = dimensionParts(row.dataset, row.dimension_key);
    const metrics = record(row.metrics);
    const source = classifications.aiSource(row.property_ref, row.day, name, medium);
    if (source === null) return 0;
    if (host === undefined) throw new Error('Expected a host dimension on a landing row');
    const page = landingPage(path, host, this.hosts);
    const identity = page ? pathIdentity(page, new URL(page).origin) : null;
    if (!page || !identity)
      return this.hosts.has(host.toLowerCase()) ? count(metrics, 'sessions') : 0;
    const urlHash = hash(page),
      key = `${urlHash}:${source}`;
    const item = this.pages.get(key) ?? {
      ...emptyCounts(),
      url_hash: urlHash,
      canonical_url: page,
      display_path: identity.display_path,
      folder: identity.folder,
      resource_class: identity.resource_class,
      ai_source: source,
      purchase_revenue: 0,
      source_metric_row_ids: [],
    };
    addCounts(item, metrics);
    item.purchase_revenue =
      item.purchase_revenue !== null && 'purchaseRevenue' in metrics
        ? item.purchase_revenue + count(metrics, 'purchaseRevenue')
        : null;
    item.source_metric_row_ids.push(row.id);
    this.pages.set(key, item);
    return 0;
  }
}

export async function clearReferralLandings(db: Database, scope: PartitionScope) {
  await db
    .deleteFrom('ai_referral_landing_daily')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('reporting_date', '>=', sql<Date>`${scope.start}::date`)
    .where('reporting_date', '<=', sql<Date>`${scope.end}::date`)
    .execute();
}

export async function insertReferralLandings(
  db: Database,
  scope: PartitionScope,
  { quality, pages }: LandingDay,
) {
  const landing = [...pages.values()];
  const size = policy.traffic.TRAFFIC_METRIC_ROW_BATCH_SIZE;
  for (let i = 0; i < landing.length; i += size)
    await db // NOSONAR
      .insertInto('ai_referral_landing_daily')
      .values(
        landing.slice(i, i + size).map((page) => ({
          ...page,
          id: randomUUID(),
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          reporting_date: quality.day,
          reporting_timezone: quality.reporting_timezone ?? 'unknown',
          analytics_quality: JSON.stringify(quality.flags),
          source_metric_row_ids: JSON.stringify(page.source_metric_row_ids.toSorted(compareText)),
          formula_version: aiTraffic.formula_version,
        })),
      )
      .execute();
}

export async function referralLandingPages(db: Database, scope: PartitionScope, priced: boolean) {
  const own = sql<boolean>`workspace_id = ${scope.workspaceId}::uuid
    and project_id = ${scope.projectId}::uuid
    and reporting_date between ${scope.start}::date and ${scope.end}::date`;
  const result = await sql<{
    url_hash: string;
    canonical_url: string;
    ai_source: string;
    sessions: number;
    key_events: number;
    purchase_revenue: number | null;
    analytics_quality: string[];
    total: number;
  }>`with pages as (
      select url_hash, ai_source, min(canonical_url) as canonical_url,
        sum(sessions)::double precision as sessions, sum(key_events) as key_events,
        case when ${priced}::boolean and bool_and(purchase_revenue is not null)
          then sum(purchase_revenue) end as purchase_revenue
      from ai_referral_landing_daily where ${own} group by url_hash, ai_source),
    flags as (
      select url_hash, ai_source, jsonb_agg(distinct flag) as analytics_quality
      from ai_referral_landing_daily, jsonb_array_elements_text(analytics_quality) as flag
      where ${own} group by url_hash, ai_source)
    select pages.*, coalesce(flags.analytics_quality, '[]') as analytics_quality,
      count(*) over ()::integer as total
    from pages left join flags using (url_hash, ai_source)
    order by sessions desc, url_hash, ai_source limit ${aiTraffic.max_landing_pages}`.execute(db);
  const pages = result.rows.map(({ total: _total, ...row }) => {
    const observed = (value: number | null) =>
      value === 0 && row.analytics_quality.length > 0 ? null : value;
    return {
      ...row,
      sessions: observed(row.sessions),
      key_events: observed(row.key_events),
      purchase_revenue: observed(row.purchase_revenue),
    };
  });
  return { pages, total: result.rows[0]?.total ?? 0 };
}
