import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import { fitsIndexKey } from '../db/index-key.ts';
import {
  observesZero,
  partitionQuality,
  type DayQuality,
  type PartitionScope,
} from '../integrations/partitions.ts';
import { aiTraffic } from '../config/ai-traffic.ts';
import { policy } from '../config.ts';
import { dimensionParts, type ReferralClassifications } from './persisted.ts';
import { metricRows } from './landing.ts';

const ITEMS = policy.integrations.datasets.ga4_item_source_medium_daily.dataset;

type ItemRow = Pick<
  Awaited<ReturnType<typeof metricRows>>[number],
  'id' | 'dataset' | 'property_ref' | 'day' | 'dimension_key' | 'metrics'
>;
type ItemDay = {
  reporting_date: string;
  complete: boolean;
  currency_code: string | null;
  item_rows: number;
};
type ItemRevenue = {
  reporting_date: string;
  item_id: string;
  ai_item_revenue: number;
  ai_items_purchased: number;
  source_metric_row_ids: string[];
};

const amount = (metrics: Record<string, unknown>, key: string) => {
  const value = metrics[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
};

export function itemRevenueProjection({
  rows,
  quality,
  classifications,
}: Readonly<{
  rows: readonly ItemRow[];
  quality: readonly (DayQuality & { currency_code: string | null })[];
  classifications: Pick<ReferralClassifications, 'aiSource' | 'classified'>;
}>) {
  const days = new Map<string, ItemDay>(
    quality.map((q) => [
      q.day,
      {
        reporting_date: q.day,
        complete: observesZero(q),
        currency_code: q.currency_code,
        item_rows: 0,
      },
    ]),
  );
  const items = new Map<string, ItemRevenue>();
  for (const row of rows) {
    const day = days.get(row.day);
    if (!day) continue;
    const m = record(row.metrics);
    const revenue = amount(m, 'itemRevenue'),
      purchased = amount(m, 'itemsPurchased');
    if (revenue === 0 && purchased === 0) continue;
    day.item_rows += 1;
    const [itemId, source = '', medium = ''] = dimensionParts(row.dataset, row.dimension_key);
    if (!itemId || !fitsIndexKey(itemId)) continue;
    if (
      !classifications.classified({ propertyRef: row.property_ref, day: row.day, source, medium })
    ) {
      day.complete = false;
      continue;
    }
    if (classifications.aiSource(row.property_ref, row.day, source, medium) === null) continue;
    const key = JSON.stringify([row.day, itemId]);
    const item = items.get(key) ?? {
      reporting_date: row.day,
      item_id: itemId,
      ai_item_revenue: 0,
      ai_items_purchased: 0,
      source_metric_row_ids: [],
    };
    item.ai_item_revenue += revenue;
    item.ai_items_purchased += purchased;
    item.source_metric_row_ids.push(row.id);
    items.set(key, item);
  }
  return { days: [...days.values()], items: [...items.values()] };
}

export async function itemRevenue(
  db: Database,
  scope: PartitionScope,
  classifications: ReferralClassifications,
) {
  const [rows, quality] = await Promise.all([
    metricRows(db, scope, [ITEMS]),
    partitionQuality(db, scope, ITEMS),
  ]);
  return itemRevenueProjection({ rows, quality, classifications });
}

export async function replaceItemRevenue(
  db: Database,
  scope: PartitionScope,
  projection: ReturnType<typeof itemRevenueProjection>,
) {
  const owned = { workspace_id: scope.workspaceId, project_id: scope.projectId };
  const size = policy.traffic.TRAFFIC_METRIC_ROW_BATCH_SIZE;
  await db
    .deleteFrom('ga4_item_revenue_days')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('reporting_date', '>=', sql<Date>`${scope.start}::date`)
    .where('reporting_date', '<=', sql<Date>`${scope.end}::date`)
    .execute();
  for (let i = 0; i < projection.days.length; i += size)
    await db // NOSONAR
      .insertInto('ga4_item_revenue_days')
      .values(
        projection.days
          .slice(i, i + size)
          .map((d) => ({ ...d, ...owned, formula_version: aiTraffic.formula_version })),
      )
      .execute();
  for (let i = 0; i < projection.items.length; i += size)
    await db // NOSONAR
      .insertInto('ga4_item_revenue_daily')
      .values(
        projection.items.slice(i, i + size).map((item) => ({
          ...item,
          ...owned,
          id: randomUUID(),
          source_metric_row_ids: JSON.stringify(item.source_metric_row_ids),
          formula_version: aiTraffic.formula_version,
        })),
      )
      .execute();
}
