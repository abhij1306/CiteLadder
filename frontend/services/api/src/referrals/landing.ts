import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import { isoDateText } from '../db/timestamps.ts';
import {
  inPartition,
  observesZero,
  partitionBatches,
  partitionQuality,
  selectedPartitions,
  type PartitionScope,
  type SelectedPartition,
} from '../integrations/partitions.ts';
import { projectHosts } from '../integrations/host-scope.ts';
import { landingPage, pathIdentity } from '../page-identity.ts';
import { dimensionParts, readReferralClassifications } from './persisted.ts';
import { hash } from '../crypto-text.ts';
import { aiTraffic } from '../config/ai-traffic.ts';
import { policy } from '../config.ts';
import { compareText } from '../text-order.ts';

const ATTRIBUTED = policy.referrals.datasets.attributed_source_medium_daily;
const REVENUE_DATASETS = ['ga4_ecommerce_source_medium_daily', ATTRIBUTED, 'ga4_landing_daily'];
const datasets = [
  'ga4_landing_daily',
  'ga4_source_medium_daily',
  'ga4_channel_daily',
  'ga4_ecommerce_source_medium_daily',
  ATTRIBUTED,
];
export async function metricRows(db: Database, scope: PartitionScope, sources: string[]) {
  const size = policy.traffic.TRAFFIC_METRIC_ROW_BATCH_SIZE;
  const fetch = (
    partition: SelectedPartition,
    after: { id: string; dimension_key: string } | null,
  ) =>
    db
      .selectFrom('integration_metric_rows')
      .selectAll()
      .select(isoDateText(sql.ref('date')).as('day'))
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where(inPartition(partition, after))
      .orderBy('dimension_key')
      .orderBy('id')
      .limit(size)
      .execute();
  const rows: Awaited<ReturnType<typeof fetch>> = [];
  const partitions = await selectedPartitions(db, { ...scope, datasets: sources });
  for await (const batch of partitionBatches(partitions, fetch, size)) rows.push(...batch.rows);
  return rows.sort((a, b) => compareText(a.id, b.id));
}
export async function referralEvidence(db: Database, scope: PartitionScope) {
  const rows = await metricRows(db, scope, datasets);
  const qualities = await Promise.all(
    datasets.map(async (dataset) => [dataset, await partitionQuality(db, scope, dataset)] as const),
  );
  return {
    rows,
    quality: Object.fromEntries(qualities),
    hosts: await projectHosts(db, scope.workspaceId, scope.projectId),
    classifications: await readReferralClassifications(db, scope),
    attributed: await readReferralClassifications(db, scope, ATTRIBUTED),
  };
}
type Evidence = Awaited<ReturnType<typeof referralEvidence>>;
type EvidenceRow = Evidence['rows'][number];
const count = (m: Record<string, unknown>, key: string) =>
  typeof m[key] === 'number' && Number.isFinite(m[key]) ? m[key] : 0;
const aiSource = (evidence: Evidence, row: EvidenceRow, source = '', medium = '') =>
  (row.dataset === ATTRIBUTED ? evidence.attributed : evidence.classifications).aiSource(
    row.property_ref,
    row.day,
    source,
    medium,
  );
type Counts = { sessions: number; engaged_sessions: number; key_events: number };
const empty = (): Counts => ({ sessions: 0, engaged_sessions: 0, key_events: 0 });
function add(target: Counts, m: Record<string, unknown>) {
  target.sessions += count(m, 'sessions');
  target.engaged_sessions += count(m, 'engagedSessions');
  target.key_events += count(m, 'keyEvents');
}
function landingExtras(rows: Evidence['rows'], evidence: Evidence) {
  let unattributed = 0;
  const landing = new Map<
    string,
    Counts & {
      url_hash: string;
      canonical_url: string;
      display_path: string;
      folder: string;
      resource_class: string;
      ai_source: string;
      purchase_revenue: number | null;
      reporting_date: string;
      reporting_timezone: string;
      analytics_quality: string[];
      source_metric_row_ids: string[];
    }
  >();
  for (const row of rows) {
    if (row.dataset !== 'ga4_landing_daily') continue;
    const parts = dimensionParts(row.dataset, row.dimension_key),
      m = record(row.metrics);
    const source = aiSource(evidence, row, parts[1], parts[2]);
    if (source === null) continue;
    const quality = evidence.quality[row.dataset]!.find((q) => q.day === row.day)!;
    const host = parts.at(-2);
    if (host === undefined) throw new Error('Expected a host dimension on a landing row');
    const page = landingPage(parts[0], host, evidence.hosts);
    if (!page) {
      if (evidence.hosts.has(host.toLowerCase())) unattributed += count(m, 'sessions');
      continue;
    }
    const tz = quality.reporting_timezone ?? 'unknown',
      urlHash = hash(page),
      key = [row.day, tz, urlHash, source].join(':');
    const identity = pathIdentity(page, new URL(page).origin)!;
    const item = landing.get(key) ?? {
      ...empty(),
      url_hash: urlHash,
      canonical_url: page,
      display_path: identity.display_path,
      folder: identity.folder,
      resource_class: identity.resource_class,
      ai_source: source,
      purchase_revenue: 0,
      reporting_date: row.day,
      reporting_timezone: tz,
      analytics_quality: quality.flags,
      source_metric_row_ids: [],
    };
    add(item, m);
    item.purchase_revenue =
      item.purchase_revenue !== null && 'purchaseRevenue' in m
        ? item.purchase_revenue + count(m, 'purchaseRevenue')
        : null;
    item.source_metric_row_ids.push(row.id);
    landing.set(key, item);
  }
  return { landing: [...landing.values()], unattributed };
}
type SourceCounts = Counts & {
  transactions: number;
  purchase_revenue: number;
  attributed_key_events: number;
  attributed_revenue: number;
};
function addSource(source: SourceCounts, row: EvidenceRow, m: Record<string, unknown>) {
  if (row.dataset === ATTRIBUTED) {
    source.attributed_key_events += count(m, 'keyEvents');
    source.attributed_revenue += count(m, 'purchaseRevenue');
  } else {
    source.transactions += count(m, 'transactions');
    source.purchase_revenue += count(m, 'purchaseRevenue');
  }
}
function sourceExtras(rows: Evidence['rows'], evidence: Evidence) {
  const sources = new Map<string, SourceCounts>();
  const channels = { ai: empty(), organic: empty(), total: empty() };
  for (const row of rows) {
    if (row.dataset === 'ga4_landing_daily') continue;
    const parts = dimensionParts(row.dataset, row.dimension_key),
      m = record(row.metrics);
    if (row.dataset === 'ga4_channel_daily') {
      add(channels.total, m);
      if (parts[0] === 'Organic Search') add(channels.organic, m);
      continue;
    }
    const aiName = aiSource(evidence, row, parts[0], parts[1]);
    if (aiName === null) continue;
    const source = sources.get(aiName) ?? {
      ...empty(),
      transactions: 0,
      purchase_revenue: 0,
      attributed_key_events: 0,
      attributed_revenue: 0,
    };
    if (row.dataset === 'ga4_source_medium_daily') {
      add(source, m);
      add(channels.ai, m);
    } else addSource(source, row, m);
    sources.set(aiName, source);
  }
  return { sources, channels };
}
export function referralExtras(evidence: Evidence, start: string, end: string) {
  const rows = evidence.rows.filter((r) => r.day >= start && r.day <= end);
  const { landing, unattributed } = landingExtras(rows, evidence);
  const { sources, channels } = sourceExtras(rows, evidence);
  const quality = Object.fromEntries(
    Object.entries(evidence.quality).map(([dataset, q]) => [
      dataset,
      q.filter((d) => d.day >= start && d.day <= end),
    ]),
  );
  const usable = (dataset: string) => quality[dataset]!.every(observesZero);
  const measure = (counts: Counts, valid: boolean) => ({
    sessions: counts.sessions >= 0 && (valid || counts.sessions > 0) ? counts.sessions : null,
    key_events:
      counts.key_events >= 0 && (valid || counts.key_events > 0) ? counts.key_events : null,
    engagement_rate:
      valid && counts.sessions > 0 ? counts.engaged_sessions / counts.sessions : null,
  });
  const channelValid = usable('ga4_channel_daily') && usable('ga4_source_medium_daily');
  const other = {
    sessions: channels.total.sessions - channels.ai.sessions - channels.organic.sessions,
    engaged_sessions:
      channels.total.engaged_sessions -
      channels.ai.engaged_sessions -
      channels.organic.engaged_sessions,
    key_events: channels.total.key_events - channels.ai.key_events - channels.organic.key_events,
  };
  const currencies = [
    ...new Set(
      REVENUE_DATASETS.flatMap((dataset) => quality[dataset]!.map((q) => q.currency_code)).filter(
        Boolean,
      ),
    ),
  ];
  const money = (dataset: string) =>
    currencies.length === 1 &&
    usable(dataset) &&
    (quality[dataset] ?? []).every((q) => q.currency_code === currencies[0]);
  return {
    landing,
    unattributed_landing: usable('ga4_landing_daily') || unattributed > 0 ? unattributed : null,
    analytics_quality: quality,
    scope: 'property-wide',
    reporting_timezone:
      quality.ga4_source_medium_daily!.find((q) => q.reporting_timezone)?.reporting_timezone ??
      null,
    currency_code: currencies.length === 1 ? currencies[0] : null,
    source_measures: [...sources].map(([ai_source, s]) => ({
      ai_source,
      ...measure(s, usable('ga4_source_medium_daily')),
      transactions: usable('ga4_ecommerce_source_medium_daily') ? s.transactions : null,
      purchase_revenue: money('ga4_ecommerce_source_medium_daily') ? s.purchase_revenue : null,
      attributed_key_events: usable(ATTRIBUTED) ? s.attributed_key_events : null,
      attributed_purchase_revenue: money(ATTRIBUTED) ? s.attributed_revenue : null,
    })),
    channel_comparison: [
      { channel: 'AI referrals', ...measure(channels.ai, channelValid) },
      { channel: 'Organic Search', ...measure(channels.organic, channelValid) },
      {
        channel: 'All other sessions',
        ...(Object.values(other).every((v) => v >= 0)
          ? measure(other, channelValid)
          : { sessions: null, key_events: null, engagement_rate: null }),
      },
    ],
    source_metric_row_count: rows.length,
    source_artifact_ids: [...new Set(rows.map((r) => r.source_artifact_id))]
      .sort(compareText)
      .slice(0, policy.traffic.TRAFFIC_PROVENANCE_ID_LIMIT),
  };
}
export async function replaceReferralLandings(
  db: Database,
  scope: PartitionScope,
  extras: ReturnType<typeof referralExtras>,
) {
  await db
    .deleteFrom('ai_referral_landing_daily')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('reporting_date', '>=', sql<Date>`${scope.start}::date`)
    .where('reporting_date', '<=', sql<Date>`${scope.end}::date`)
    .execute();
  for (let i = 0; i < extras.landing.length; i += policy.traffic.TRAFFIC_METRIC_ROW_BATCH_SIZE) {
    await db // NOSONAR
      .insertInto('ai_referral_landing_daily')
      .values(
        extras.landing.slice(i, i + policy.traffic.TRAFFIC_METRIC_ROW_BATCH_SIZE).map((r) => ({
          ...r,
          id: randomUUID(),
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          analytics_quality: JSON.stringify(r.analytics_quality),
          source_metric_row_ids: JSON.stringify(r.source_metric_row_ids),
          formula_version: aiTraffic.formula_version,
        })),
      )
      .execute();
  }
}
