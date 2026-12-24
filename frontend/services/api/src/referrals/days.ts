import { sql } from 'kysely';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { isoDateText } from '../db/timestamps.ts';
import { record } from '../db/json.ts';
import { groupBy } from '../lists.ts';
import {
  inPartition,
  partitionBatches,
  partitionQuality,
  selectedPartitions,
  type PartitionScope,
  type SelectedPartition,
} from '../integrations/partitions.ts';
import { projectHosts } from '../integrations/host-scope.ts';
import { IdSample } from '../traffic/accumulators.ts';
import { clearItemRevenue, insertItemRevenue, ITEMS, ItemRevenueDay } from './item-revenue.ts';
import {
  addCounts,
  clearReferralLandings,
  count,
  emptyCounts,
  emptySource,
  insertReferralLandings,
  LandingDay,
  type SourceCounts,
} from './landing.ts';
import { dimensionParts, ReferralClassifications } from './persisted.ts';

const { source_medium_daily: SOURCE_MEDIUM, attributed_source_medium_daily: ATTRIBUTED } =
  policy.referrals.datasets;
const LANDING = 'ga4_landing_daily';
const CHANNEL = 'ga4_channel_daily';
const ECOMMERCE = 'ga4_ecommerce_source_medium_daily';
const CLASSIFIED = new Set<string>([SOURCE_MEDIUM, ATTRIBUTED]);
const MEASURED = [LANDING, SOURCE_MEDIUM, CHANNEL, ECOMMERCE, ATTRIBUTED];
const BATCH_SIZE = policy.traffic.TRAFFIC_PARTITION_READ_ROWS;

function dayRows(
  db: Database,
  scope: PartitionScope,
  page: Readonly<{
    partition: SelectedPartition;
    after: { id: string; dimension_key: string } | null;
  }>,
) {
  const classified = CLASSIFIED.has(page.partition.dataset);
  return db
    .selectFrom('integration_metric_rows as row')
    .select([
      'row.id',
      'row.property_ref',
      'row.dataset',
      'row.dimension_key',
      'row.metrics',
      'row.source_artifact_id',
      isoDateText(sql.ref('row.date')).as('day'),
    ])
    .$if(classified, (query) =>
      query
        .leftJoin('referral_events as event', (join) =>
          join
            .onRef('event.source_metric_row_id', '=', 'row.id')
            .on('event.workspace_id', '=', scope.workspaceId)
            .on('event.project_id', '=', scope.projectId),
        )
        .leftJoin('referral_classifications as classification', (join) =>
          join
            .onRef('classification.referral_event_id', '=', 'event.id')
            .on('classification.workspace_id', '=', scope.workspaceId)
            .on('classification.project_id', '=', scope.projectId),
        )
        .select([
          'classification.id as classification_id',
          'classification.is_ai_referral',
          'classification.ai_source',
        ]),
    )
    .where('row.workspace_id', '=', scope.workspaceId)
    .where('row.project_id', '=', scope.projectId)
    .where(inPartition(page.partition, page.after, 'row'))
    .orderBy('row.dimension_key')
    .orderBy('row.id')
    .limit(BATCH_SIZE)
    .execute();
}
type DayRow = Awaited<ReturnType<typeof dayRows>>[number];

function wholeSessions(metrics: Record<string, unknown>): number {
  if (typeof metrics.sessions === 'boolean') return Number(metrics.sessions);
  return typeof metrics.sessions === 'number' ? Math.trunc(metrics.sessions) : 0;
}

export class ReferralDay {
  readonly day: string;
  rows = 0;
  unattributed = 0;
  readonly artifactIds = new Set<string>();
  readonly sources = new Map<string, SourceCounts>();
  readonly channels = { ai: emptyCounts(), organic: emptyCounts(), total: emptyCounts() };
  readonly classificationIds = new IdSample();
  readonly referrals = {
    reported: false,
    pending: false,
    sessions: 0,
    ai: new Map<string, number>(),
  };

  constructor(day: string) {
    this.day = day;
  }

  source(name: string): SourceCounts {
    const source = this.sources.get(name) ?? emptySource();
    this.sources.set(name, source);
    return source;
  }

  addReferral(row: DayRow, metrics: Record<string, unknown>) {
    const sessions = wholeSessions(metrics);
    const { referrals } = this;
    referrals.reported = true;
    referrals.sessions += sessions;
    if (row.classification_id == null) {
      referrals.pending = true;
      return;
    }
    this.classificationIds.add(row.classification_id);
    if (row.is_ai_referral && row.ai_source != null)
      referrals.ai.set(row.ai_source, (referrals.ai.get(row.ai_source) ?? 0) + sessions);
  }
}

class DayScan {
  readonly totals: ReferralDay;
  readonly landing: LandingDay;
  readonly items: ItemRevenueDay;
  private readonly classifications = new ReferralClassifications([]);
  private readonly attributed = new ReferralClassifications([]);

  constructor(totals: ReferralDay, landing: LandingDay, items: ItemRevenueDay) {
    this.totals = totals;
    this.landing = landing;
    this.items = items;
  }

  add(row: DayRow) {
    const metrics = record(row.metrics);
    if (row.dataset === ITEMS) {
      this.items.add(row, this.classifications);
      return;
    }
    this.totals.rows += 1;
    this.totals.artifactIds.add(row.source_artifact_id);
    if (row.dataset === CHANNEL) {
      addCounts(this.totals.channels.total, metrics);
      if (dimensionParts(row.dataset, row.dimension_key)[0] === 'Organic Search')
        addCounts(this.totals.channels.organic, metrics);
    } else if (row.dataset === LANDING)
      this.totals.unattributed += this.landing.add(row, this.classifications);
    else this.addSource(row, metrics);
  }

  private addSource(row: DayRow, metrics: Record<string, unknown>) {
    const classifications = row.dataset === ATTRIBUTED ? this.attributed : this.classifications;
    if (row.classification_id != null)
      classifications.add({
        ...row,
        date: row.day,
        is_ai_referral: row.is_ai_referral === true,
        ai_source: row.ai_source ?? '',
      });
    if (row.dataset === SOURCE_MEDIUM) this.totals.addReferral(row, metrics);
    const [name, medium = ''] = dimensionParts(row.dataset, row.dimension_key);
    const ai = classifications.aiSource(row.property_ref, row.day, name, medium);
    if (ai === null) return;
    const source = this.totals.source(ai);
    if (row.dataset === SOURCE_MEDIUM) {
      addCounts(source, metrics);
      addCounts(this.totals.channels.ai, metrics);
    } else if (row.dataset === ATTRIBUTED) {
      source.attributed_key_events += count(metrics, 'keyEvents');
      source.attributed_revenue += count(metrics, 'purchaseRevenue');
    } else {
      source.transactions += count(metrics, 'transactions');
      source.purchase_revenue += count(metrics, 'purchaseRevenue');
    }
  }
}

export async function projectReferralDays(
  db: Database,
  scope: PartitionScope,
  checkCancelled: (boundary: string) => Promise<void>,
) {
  const quality: Record<string, Awaited<ReturnType<typeof partitionQuality>>> = {};
  for (const dataset of MEASURED) quality[dataset] = await partitionQuality(db, scope, dataset); // NOSONAR
  const hosts = await projectHosts(db, scope.workspaceId, scope.projectId);
  const partitions = groupBy(
    await selectedPartitions(db, { ...scope, datasets: [...MEASURED, ITEMS], dayFirst: true }),
    (partition) => partition.day,
  );
  await clearReferralLandings(db, scope);
  await clearItemRevenue(db, scope);
  const itemQuality = new Map(
    (await partitionQuality(db, scope, ITEMS)).map((quality) => [quality.day, quality]),
  );
  const days: ReferralDay[] = [];
  for (const landingQuality of quality[LANDING] ?? []) {
    const { day } = landingQuality;
    const items = itemQuality.get(day);
    if (!items) throw new Error(`Expected item quality for ${day}`);
    const scan = new DayScan(
      new ReferralDay(day),
      new LandingDay(landingQuality, hosts),
      new ItemRevenueDay(items),
    );
    const own = partitions.get(day) ?? [];
    const classifiedFirst = [
      ...own.filter((partition) => CLASSIFIED.has(partition.dataset)),
      ...own.filter((partition) => !CLASSIFIED.has(partition.dataset)),
    ];
    let last = '';
    for await (/* NOSONAR */ const batch of partitionBatches(
      classifiedFirst,
      (partition, after) => dayRows(db, scope, { partition, after }),
      BATCH_SIZE,
    )) {
      await checkCancelled('classification batch');
      for (const row of batch.rows) {
        if (row.id !== last) scan.add(row);
        last = row.id;
      }
    }
    await insertReferralLandings(db, scope, scan.landing); // NOSONAR
    await insertItemRevenue(db, scope, scan.items); // NOSONAR
    days.push(scan.totals);
  }
  return { quality, days };
}
export type ReferralDays = Awaited<ReturnType<typeof projectReferralDays>>;
