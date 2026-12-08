import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { hash } from '../crypto-text.ts';
import { canonicalPage, landingPage, pathIdentity } from '../page-identity.ts';
import { dimensionValues, metricCount, numberOrNull, type MetricRow } from './accumulators.ts';
import { selectedPartitions } from '../integrations/partitions.ts';
import { metricRowBatches } from './scan.ts';
import { groupBy } from '../lists.ts';

const p = policy.traffic;
const MAX_URL_LENGTH = 2048;

type PageDay = {
  reporting_date: string;
  url_hash: string;
  canonical_url: string;
  source_metric_row_ids: string[];
};
type SearchDay = PageDay & {
  clicks: number;
  impressions: number;
  position_weighted: number;
  position_impressions: number;
};
type OrganicDay = PageDay & { sessions: number; key_events: number };
type PageDayScope = { workspaceId: string; projectId: string; start: string; end: string };

function pageDay<T extends PageDay>({
  map,
  row,
  page,
  create,
}: Readonly<{
  map: Map<string, T>;
  row: MetricRow;
  page: string;
  create: (day: PageDay) => T;
}>): T | null {
  if (page.length > MAX_URL_LENGTH) return null;
  const urlHash = hash(page),
    key = row.date + ':' + urlHash;
  let day = map.get(key);
  if (!day) {
    day = create({
      reporting_date: row.date,
      url_hash: urlHash,
      canonical_url: page,
      source_metric_row_ids: [],
    });
    map.set(key, day);
  }
  day.source_metric_row_ids.push(row.id);
  return day;
}

export class PageDays {
  readonly search = new Map<string, SearchDay>();
  readonly organic = new Map<string, OrganicDay>();
  private readonly origin: string | null;
  private readonly hosts: ReadonlySet<string>;

  constructor(origin: string | null | undefined, hosts: ReadonlySet<string>) {
    this.origin = origin ?? null;
    this.hosts = hosts;
  }

  clear() {
    this.search.clear();
    this.organic.clear();
  }

  add(rows: readonly MetricRow[]) {
    for (const row of rows) {
      const values = dimensionValues(row);
      if (!values) continue;
      if (row.dataset === p.DATASET_GSC_PAGE_DAILY) this.addSearch(row, values[0]);
      else if (row.dataset === p.DATASET_GA4_LANDING_DAILY) this.addOrganic(row, values);
    }
  }

  private addSearch(row: MetricRow, raw: string) {
    const page = canonicalPage(raw, this.origin);
    if (!page || pathIdentity(page, new URL(page).origin)?.identity !== 'exact') return;
    const day = pageDay({
      map: this.search,
      row,
      page,
      create: (base) => ({
        ...base,
        clicks: 0,
        impressions: 0,
        position_weighted: 0,
        position_impressions: 0,
      }),
    });
    if (!day) return;
    const impressions = metricCount(row, 'impressions');
    day.clicks += metricCount(row, 'clicks');
    day.impressions += impressions;
    const position = numberOrNull(row.metrics?.position);
    if (position === null) return;
    day.position_weighted += position * impressions;
    day.position_impressions += impressions;
  }

  private addOrganic(row: MetricRow, values: readonly string[]) {
    const [path, , medium, host] = values;
    if (path === undefined || medium === undefined || host === undefined) return;
    if (!p.TRAFFIC_GA4_ORGANIC_MEDIUMS.includes(medium.trim().toLowerCase())) return;
    const page = landingPage(path, host, this.hosts);
    if (!page) return;
    const day = pageDay({
      map: this.organic,
      row,
      page,
      create: (base) => ({ ...base, sessions: 0, key_events: 0 }),
    });
    if (!day) return;
    day.sessions += metricCount(row, 'sessions');
    day.key_events += numberOrNull(row.metrics?.keyEvents) ?? 0;
  }
}

async function clearPageDays(db: Database, scope: PageDayScope, keep: readonly string[]) {
  const start = sql<Date>`${scope.start}::date`,
    end = sql<Date>`${scope.end}::date`,
    kept = sql<boolean>`not (reporting_date = any(${keep}::date[]))`;
  await db
    .deleteFrom('search_console_page_daily')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('reporting_date', '>=', start)
    .where('reporting_date', '<=', end)
    .where(kept)
    .execute();
  await db
    .deleteFrom('organic_landing_daily')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('reporting_date', '>=', start)
    .where('reporting_date', '<=', end)
    .where(kept)
    .execute();
}

async function insertPageDays(db: Database, scope: PageDayScope, days: PageDays) {
  const owned = {
    workspace_id: scope.workspaceId,
    project_id: scope.projectId,
    formula_version: p.TRAFFIC_FORMULA_VERSION,
  };
  const row = (day: PageDay) => ({
    ...owned,
    id: randomUUID(),
    source_metric_row_ids: JSON.stringify(day.source_metric_row_ids),
  });
  const size = p.TRAFFIC_METRIC_ROW_BATCH_SIZE;
  const search = [...days.search.values()],
    organic = [...days.organic.values()];
  for (let i = 0; i < search.length; i += size)
    await db // NOSONAR
      .insertInto('search_console_page_daily')
      .values(search.slice(i, i + size).map((day) => ({ ...day, ...row(day) })))
      .execute();
  for (let i = 0; i < organic.length; i += size)
    await db // NOSONAR
      .insertInto('organic_landing_daily')
      .values(organic.slice(i, i + size).map((day) => ({ ...day, ...row(day) })))
      .execute();
}

export async function projectPageDays(
  db: Database,
  scope: PageDayScope,
  input: Readonly<{ days: PageDays; checkCancelled: (boundary: string) => Promise<void> }>,
) {
  const partitions = await selectedPartitions(db, {
    ...scope,
    datasets: [p.DATASET_GSC_PAGE_DAILY, p.DATASET_GA4_LANDING_DAILY],
    dayFirst: true,
  });
  const days = groupBy(partitions, (partition) => partition.day);
  await clearPageDays(db, scope, [...days.keys()]);
  for (const [day, group] of days) {
    for await (/* NOSONAR */ const batch of metricRowBatches(db, scope, group)) {
      await input.checkCancelled('page-day batch');
      input.days.add(batch.rows);
    }
    await /* NOSONAR */ db.transaction().execute(async (trx) => {
      await clearPageDays(trx, { ...scope, start: day, end: day }, []);
      await insertPageDays(trx, scope, input.days);
    });
    input.days.clear();
  }
}
