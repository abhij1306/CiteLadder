import { policy } from '../config.ts';
import type { ReferralClassifications } from '../referrals/persisted.ts';
import { addDays, utcDay } from '../calendar-days.ts';
import {
  dimensionValues,
  Ga4Accum,
  GscAccum,
  IdSample,
  provenance,
  sampledArtifactIds,
  sampledRowIds,
  sourceCounts,
  type MetricRow,
  type Tracking,
} from './accumulators.ts';
import { ArtifactIndex } from './artifact-set.ts';
import { hash } from '../crypto-text.ts';
import { canonicalPage, landingPage } from '../page-identity.ts';
import { normalizeQuery } from './normalization.ts';
import { compareText } from '../text-order.ts';
import { observesZero, type DayQuality } from '../integrations/partitions.ts';
import type { NonEmpty } from '../lists.ts';

const p = policy.traffic;
type Measures = Record<string, number | null>;
type Sources = { source_metric_row_ids: string[]; source_artifact_ids: string[] };
type Stat = Sources & { metrics: Measures };
type Page = Stat & { canonical_url: string; url_hash: string };
type Query = Stat & { normalized_query: string };
type Dimension = Stat & { dimension: string; dimension_key: string; display_value: string };
type Point = { date: string; value: number | null };
export type Projection = Sources & {
  granularity: string;
  metrics: {
    totals: Measures;
    series: Record<string, Point[]>;
    provenance: Record<string, number | boolean>;
  };
  pages: Page[];
  queries: Query[];
  dimensions: Dimension[];
  dimension_counts: Record<string, number>;
};
export type ProjectionWindow = {
  windowStart: string;
  windowEnd: string;
  granularities: NonEmpty<string>;
  projectOrigin?: string | null;
  allowedHosts?: ReadonlySet<string>;
  referrals: ReferralClassifications;
  statRowIds?: boolean;
};
type Stats = Pick<Projection, 'pages' | 'queries' | 'dimensions' | 'dimension_counts'> & {
  sampled: number;
};

function bucketStart(day: string, grain: string): string {
  if (grain === 'week') return addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
  return grain === 'month' ? `${day.slice(0, 7)}-01` : day;
}

type Buckets = Map<string, { gsc: GscAccum; ga4: Ga4Accum }>;

function bucketsFor(window: ProjectionWindow, grain: string): Buckets {
  const buckets: Buckets = new Map();
  let start = bucketStart(window.windowStart, grain);
  while (start <= window.windowEnd) {
    buckets.set(start, { gsc: new GscAccum('none'), ga4: new Ga4Accum('none') });
    if (grain === 'month') {
      const date = new Date(`${start}T00:00:00Z`);
      date.setUTCMonth(date.getUTCMonth() + 1);
      start = utcDay(date);
    } else start = addDays(start, grain === 'week' ? 7 : 1);
  }
  return buckets;
}

const identity = (row: MetricRow) =>
  JSON.stringify([row.property_ref, row.provider, row.dataset, row.date, row.dimension_key]);
const ordered = <T>(map: Map<string, T>) => [...map].sort(([a], [b]) => compareText(a, b));
function getOrAdd<T>(map: Map<string, T>, key: string, create: () => T): T {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}
class SourcedStat implements Stat {
  readonly metrics: Measures;
  private readonly accums: Parameters<typeof sourceCounts>[0];

  constructor(measures: Measures, accums: Parameters<typeof sourceCounts>[0]) {
    this.metrics = { ...measures, ...sourceCounts(accums) };
    this.accums = accums;
  }

  get source_metric_row_ids() {
    return sampledRowIds(this.accums);
  }

  get source_artifact_ids() {
    return sampledArtifactIds(this.accums);
  }
}

const RETAINED_BYTES = { key: 1000, artifactWord: 8, rowId: 90 };

export class ProjectionTooLargeError extends Error {}

export class TrafficProjectionBuilder {
  private retainedBytes = 0;
  private readonly window: ProjectionWindow;
  private readonly series = new Map<string, Buckets>();
  private readonly pending = new Map<string, MetricRow>();
  private orderedIdentity: string | null = null;
  private readonly totalsGsc = new GscAccum('none');
  private readonly totalsGa4 = new Ga4Accum('none');
  private readonly tracking: Tracking;
  private readonly rowIds = new IdSample();
  private readonly artifactIds = new Set<string>();
  private readonly artifacts = new ArtifactIndex();
  private built: Stats | null = null;
  private readonly pages = new Map<string, { gsc: GscAccum; ga4: Ga4Accum }>();
  private readonly queries = new Map<string, GscAccum>();
  private readonly dimensions = new Map<string, Map<string, GscAccum>>();
  private excludedHostRows = 0;
  private readonly qualities = new Map<string, readonly DayQuality[]>();

  constructor(window: ProjectionWindow) {
    if (
      window.granularities.some((grain) => !p.TRAFFIC_SNAPSHOT_GRANULARITIES.includes(grain)) ||
      window.windowEnd < window.windowStart
    )
      throw new Error('Invalid traffic window');
    this.window = window;
    this.tracking = window.statRowIds === false ? 'counted' : 'sampled';
    for (const grain of window.granularities) this.series.set(grain, bucketsFor(window, grain));
  }

  private bucketsOn(day: string) {
    return [...this.series].map(([grain, buckets]) => buckets.get(bucketStart(day, grain))!);
  }

  addBatch(rows: readonly MetricRow[], orderedByIdentity = false) {
    for (const row of rows) {
      const key = identity(row);
      if (orderedByIdentity && this.orderedIdentity !== null && this.orderedIdentity !== key)
        this.flush();
      if (orderedByIdentity) this.orderedIdentity = key;
      const previous = this.pending.get(key);
      if (!previous || row.resync_seq > previous.resync_seq) this.pending.set(key, row);
    }
  }
  partitionQuality(dataset: string, days: readonly DayQuality[]) {
    this.qualities.set(dataset, days);
    if (dataset !== p.DATASET_GSC_DAY_DAILY) return;
    for (const q of days) {
      const day = q.day;
      if (!observesZero(q) || day < this.window.windowStart || day > this.window.windowEnd)
        continue;
      this.totalsGsc.hasRows = true;
      for (const bucket of this.bucketsOn(day)) bucket.gsc.hasRows = true;
    }
  }
  private measures(
    value: Measures,
    datasets: string[],
    start = this.window.windowStart,
    end = this.window.windowEnd,
  ) {
    const days = datasets.flatMap((dataset) =>
      (this.qualities.get(dataset) ?? []).filter((q) => q.day >= start && q.day <= end),
    );
    return days.length > 0 && !days.some(observesZero)
      ? Object.fromEntries(Object.entries(value).map(([key, v]) => [key, v === 0 ? null : v]))
      : value;
  }

  finish() {
    this.flush();
    this.orderedIdentity = null;
  }

  private flush() {
    const key = (row: MetricRow) => [row.date, row.dataset, row.dimension_key, row.id].join('\0');
    for (const row of [...this.pending.values()].sort((a, b) => compareText(key(a), key(b))))
      this.fold(row);
    this.pending.clear();
  }

  private retain(bytes: number) {
    this.retainedBytes += bytes;
    if (this.retainedBytes > p.TRAFFIC_PROJECTION_MAX_BYTES)
      throw new ProjectionTooLargeError(
        `Too many distinct pages and queries from ${this.window.windowStart} to ${this.window.windowEnd}`,
      );
  }

  private newAccum() {
    this.retain(RETAINED_BYTES.key);
    return new GscAccum(this.tracking, this.artifacts);
  }

  private addTo(accum: GscAccum | Ga4Accum | undefined, row: MetricRow) {
    if (!accum) return;
    const words = accum.artifactIds.wordCount;
    const rowIds = accum.rowIds.held;
    accum.add(row);
    this.retain(
      (accum.artifactIds.wordCount - words) * RETAINED_BYTES.artifactWord +
        (accum.rowIds.held - rowIds) * RETAINED_BYTES.rowId,
    );
  }

  private page(raw: string) {
    const canonical = canonicalPage(raw, this.window.projectOrigin);
    return canonical
      ? getOrAdd(this.pages, canonical, () => ({
          gsc: this.newAccum(),
          ga4: new Ga4Accum(this.tracking, this.artifacts),
        }))
      : null;
  }

  private dimension(row: MetricRow, values: NonEmpty<string>): boolean {
    const mapping: Record<string, string> = p.PERFORMANCE_DATASET_DIMENSIONS;
    const dimension = mapping[row.dataset];
    if (!dimension || dimension === 'page' || dimension === 'query') return false;
    let key = values[0]?.trim() ?? '';
    if (dimension === 'day') key = row.date;
    else if (dimension === 'bing_page') key = canonicalPage(key, this.window.projectOrigin) ?? '';
    else if (dimension === 'bing_query') key = normalizeQuery(key);
    if (!key) return false;
    const bucket = getOrAdd(this.dimensions, dimension, () => new Map<string, GscAccum>());
    this.addTo(
      getOrAdd(bucket, key, () => this.newAccum()),
      row,
    );
    return true;
  }

  private fold(row: MetricRow) {
    if (row.date < this.window.windowStart || row.date > this.window.windowEnd) return;
    const values = dimensionValues(row);
    if (!values) return;
    const dimensioned = this.dimension(row, values);
    if (this.measure(row, values) || dimensioned) {
      this.rowIds.add(row.id);
      this.artifactIds.add(row.source_artifact_id);
    }
  }

  private measure(row: MetricRow, values: NonEmpty<string>): boolean {
    const buckets = this.bucketsOn(row.date);
    if (row.dataset === p.DATASET_GSC_DAY_DAILY) {
      this.totalsGsc.add(row);
      for (const bucket of buckets) bucket.gsc.add(row);
      return true;
    }
    if (row.dataset === p.DATASET_GSC_PAGE_DAILY) {
      const page = this.page(values[0]);
      this.addTo(page?.gsc, row);
      return page !== null;
    }
    if (row.dataset === p.DATASET_GSC_QUERY_DAILY) {
      const query = normalizeQuery(values[0]);
      if (query)
        this.addTo(
          getOrAdd(this.queries, query, () => this.newAccum()),
          row,
        );
      return query !== '';
    }
    return this.foldGa4(
      row,
      values,
      buckets.map((bucket) => bucket.ga4),
    );
  }

  private foldGa4(row: MetricRow, values: NonEmpty<string>, buckets: Ga4Accum[]): boolean {
    const ai = (source: string | undefined, medium: string | undefined) =>
      this.window.referrals.aiSource(row.property_ref, row.date, source ?? '', medium ?? '') !==
      null;
    if (row.dataset === p.DATASET_GA4_LANDING_DAILY) return this.foldLanding(row, values, ai);
    const included =
      row.dataset === p.DATASET_GA4_CHANNEL_DAILY
        ? p.TRAFFIC_GA4_ORGANIC_CHANNEL_GROUPS.includes(values[0].trim())
        : row.dataset === p.DATASET_GA4_SOURCE_MEDIUM_DAILY && ai(values[0], values[1]);
    if (included) {
      this.totalsGa4.add(row);
      for (const bucket of buckets) bucket.add(row);
    }
    return included;
  }

  private foldLanding(
    row: MetricRow,
    values: NonEmpty<string>,
    ai: (source: string | undefined, medium: string | undefined) => boolean,
  ): boolean {
    const hosts =
      this.window.allowedHosts ??
      new Set(this.window.projectOrigin ? [new URL(this.window.projectOrigin).hostname] : []);
    const [path, source, medium, host] = values;
    if (medium === undefined || host === undefined)
      throw new Error('Expected medium and host dimensions on a GA4 landing row');
    if (!hosts.has(host.toLowerCase())) {
      this.excludedHostRows++;
      return false;
    }
    const canonical = landingPage(path, host, hosts);
    if (!p.TRAFFIC_GA4_ORGANIC_MEDIUMS.includes(medium.trim().toLowerCase()) && !ai(source, medium))
      return false;
    const page = canonical ? this.page(canonical) : null;
    this.addTo(page?.ga4, row);
    return page !== null;
  }

  private dimensionStats(dimension: string): Map<string, GscAccum> {
    if (dimension === 'query') return this.queries;
    if (dimension !== 'page') return this.dimensions.get(dimension) ?? new Map<string, GscAccum>();
    const searched = [...this.pages].filter(([, page]) => page.gsc.hasRows);
    return new Map(searched.map(([url, page]) => [url, page.gsc]));
  }

  private stats(): Stats {
    if (this.built) return this.built;
    this.finish();
    const pages = ordered(this.pages).map(([url, a]) =>
      Object.assign(
        new SourcedStat(
          {
            ...this.measures(a.gsc.measures(), [p.DATASET_GSC_PAGE_DAILY]),
            ...this.measures(a.ga4.measures(), [p.DATASET_GA4_LANDING_DAILY]),
          },
          [a.gsc, a.ga4],
        ),
        { canonical_url: url, url_hash: hash(url) },
      ),
    );
    const queries = ordered(this.queries).map(([query, a]) =>
      Object.assign(
        new SourcedStat(this.measures(a.measures(), [p.DATASET_GSC_QUERY_DAILY]), [a]),
        { normalized_query: query },
      ),
    );
    const dimensions: Dimension[] = [];
    const dimensionCounts: Record<string, number> = {};
    for (const dimension of p.PERFORMANCE_TABLE_DIMENSION_ORDER) {
      const bucket = this.dimensionStats(dimension);
      dimensionCounts[dimension] = bucket.size;
      for (const [key, a] of ordered(bucket)) {
        const datasets = Object.entries(p.PERFORMANCE_DATASET_DIMENSIONS)
          .filter(([, d]) => d === dimension)
          .map(([dataset]) => dataset);
        dimensions.push(
          Object.assign(new SourcedStat(this.measures(a.measures(), datasets), [a]), {
            dimension,
            dimension_key: key,
            display_value: key,
          }),
        );
      }
    }
    const sampled = [...pages, ...queries, ...dimensions].filter(
      (row) => 'source_metric_row_count' in row.metrics || 'source_artifact_count' in row.metrics,
    ).length;
    this.built = { pages, queries, dimensions, dimension_counts: dimensionCounts, sampled };
    return this.built;
  }

  build(granularity: string): Projection {
    const buckets = this.series.get(granularity);
    if (!buckets) throw new Error('Granularity not built by this traffic projection');
    const starts = [...buckets.keys()];
    const stats = this.stats();
    const ga4Datasets = [p.DATASET_GA4_CHANNEL_DAILY, p.DATASET_GA4_SOURCE_MEDIUM_DAILY];
    const totals = {
      ...this.measures(this.totalsGsc.measures(true), [p.DATASET_GSC_DAY_DAILY]),
      ...this.measures(this.totalsGa4.measures(), ga4Datasets),
    };
    const series: Record<string, Point[]> = Object.fromEntries(
      Object.keys(totals).map((key) => [key, []]),
    );
    for (const [index, start] of starts.entries()) {
      const bucket = buckets.get(start)!;
      const next = starts[index + 1];
      const end = next ? addDays(next, -1) : this.window.windowEnd;
      const measures = {
        ...this.measures(bucket.gsc.measures(true), [p.DATASET_GSC_DAY_DAILY], start, end),
        ...this.measures(bucket.ga4.measures(), ga4Datasets, start, end),
      };
      for (const [key, value] of Object.entries(measures))
        series[key]!.push({
          date: start < this.window.windowStart ? this.window.windowStart : start,
          value,
        });
    }
    const rows = this.rowIds.ids();
    const artifacts = provenance(this.artifactIds);
    return {
      granularity,
      metrics: {
        totals,
        series,
        provenance: {
          id_limit: p.TRAFFIC_PROVENANCE_ID_LIMIT,
          excluded_host_rows: this.excludedHostRows,
          metric_row_total: this.rowIds.total,
          artifact_total: artifacts.total,
          metric_rows_sampled: rows.length < this.rowIds.total,
          artifacts_sampled: artifacts.ids.length < artifacts.total,
          sampled_stat_rows: stats.sampled,
        },
      },
      pages: stats.pages,
      queries: stats.queries,
      dimensions: stats.dimensions,
      dimension_counts: stats.dimension_counts,
      source_metric_row_ids: rows,
      source_artifact_ids: artifacts.ids,
    };
  }
}

export function buildTrafficProjection(
  input: Omit<ProjectionWindow, 'granularities'> & { granularity: string; rows: MetricRow[] },
): Projection {
  const builder = new TrafficProjectionBuilder({ ...input, granularities: [input.granularity] });
  builder.addBatch(input.rows);
  return builder.build(input.granularity);
}
