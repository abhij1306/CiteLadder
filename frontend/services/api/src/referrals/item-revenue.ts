import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import { fitsIndexKey } from '../db/index-key.ts';
import { observesZero, type DayQuality, type PartitionScope } from '../integrations/partitions.ts';
import { aiTraffic } from '../config/ai-traffic.ts';
import { policy } from '../config.ts';
import { dimensionParts, type ReferralClassifications } from './persisted.ts';
import { compareText } from '../text-order.ts';

export const ITEMS = policy.integrations.datasets.ga4_item_source_medium_daily.dataset;

type ItemRow = Readonly<{
  id: string;
  dataset: string;
  property_ref: string;
  day: string;
  dimension_key: string;
  metrics: unknown;
}>;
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

export class ItemRevenueDay {
  readonly day: ItemDay;
  readonly items = new Map<string, ItemRevenue>();

  constructor(quality: DayQuality & { currency_code: string | null }) {
    this.day = {
      reporting_date: quality.day,
      complete: observesZero(quality),
      currency_code: quality.currency_code,
      item_rows: 0,
    };
  }

  add(row: ItemRow, classifications: Pick<ReferralClassifications, 'aiSource' | 'classified'>) {
    const m = record(row.metrics);
    const revenue = amount(m, 'itemRevenue'),
      purchased = amount(m, 'itemsPurchased');
    if (revenue === 0 && purchased === 0) return;
    this.day.item_rows += 1;
    const [itemId, source = '', medium = ''] = dimensionParts(row.dataset, row.dimension_key);
    if (!itemId || !fitsIndexKey(itemId)) return;
    if (
      !classifications.classified({ propertyRef: row.property_ref, day: row.day, source, medium })
    ) {
      this.day.complete = false;
      return;
    }
    if (classifications.aiSource(row.property_ref, row.day, source, medium) === null) return;
    const item = this.items.get(itemId) ?? {
      reporting_date: row.day,
      item_id: itemId,
      ai_item_revenue: 0,
      ai_items_purchased: 0,
      source_metric_row_ids: [],
    };
    item.ai_item_revenue += revenue;
    item.ai_items_purchased += purchased;
    item.source_metric_row_ids.push(row.id);
    this.items.set(itemId, item);
  }
}

export async function clearItemRevenue(db: Database, scope: PartitionScope) {
  await db
    .deleteFrom('ga4_item_revenue_days')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('reporting_date', '>=', sql<Date>`${scope.start}::date`)
    .where('reporting_date', '<=', sql<Date>`${scope.end}::date`)
    .execute();
}

export async function insertItemRevenue(
  db: Database,
  scope: PartitionScope,
  { day, items }: ItemRevenueDay,
) {
  const owned = {
    workspace_id: scope.workspaceId,
    project_id: scope.projectId,
    formula_version: aiTraffic.formula_version,
  };
  await db
    .insertInto('ga4_item_revenue_days')
    .values({ ...day, ...owned })
    .execute();
  const rows = [...items.values()];
  const size = policy.traffic.TRAFFIC_METRIC_ROW_BATCH_SIZE;
  for (let i = 0; i < rows.length; i += size)
    await db // NOSONAR
      .insertInto('ga4_item_revenue_daily')
      .values(
        rows.slice(i, i + size).map((item) => ({
          ...item,
          ...owned,
          id: randomUUID(),
          source_metric_row_ids: JSON.stringify(item.source_metric_row_ids.toSorted(compareText)),
        })),
      )
      .execute();
}
