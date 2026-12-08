import { policy } from '../config.ts';
import { compareText } from '../text-order.ts';
import type { NonEmpty } from '../lists.ts';

export type MetricRow = {
  id: string;
  property_ref: string;
  provider: string;
  dataset: string;
  date: string;
  dimension_key: string;
  metrics: Record<string, unknown> | null;
  source_artifact_id: string;
  resync_seq: number;
  importer_version?: string;
};

export function dimensionValues(row: MetricRow): NonEmpty<string> | null {
  const arity: Record<string, number> = policy.traffic.dimension_arity;
  const count = arity[row.dataset];
  if (count === undefined) return null;
  const separator = policy.traffic.dimension_key_separator;
  const parts = row.dimension_key.split(separator);
  if (parts.length < count) return null;
  return [
    parts.slice(0, parts.length - count + 1).join(separator),
    ...parts.slice(parts.length - count + 1),
  ];
}

export function metricCount(row: MetricRow, key: string): number {
  return Math.trunc(numberOrNull(row.metrics?.[key]) ?? 0);
}

export function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export type Tracking = 'none' | 'counted' | 'sampled';

export class IdSample {
  private kept: string[] = [];
  private ceiling: string | null = null;
  private readonly keep: boolean;
  total = 0;

  constructor(keep = true) {
    this.keep = keep;
  }

  add(id: string) {
    this.total += 1;
    if (!this.keep) return;
    if (this.ceiling !== null && compareText(id, this.ceiling) >= 0) return;
    this.kept.push(id);
    if (this.kept.length >= 2 * policy.traffic.TRAFFIC_PROVENANCE_ID_LIMIT) this.trim();
  }

  get held() {
    return this.kept.length;
  }

  ids(): string[] {
    this.trim();
    return [...this.kept];
  }

  private trim() {
    const limit = policy.traffic.TRAFFIC_PROVENANCE_ID_LIMIT;
    this.kept = [...new Set(this.kept)].sort(compareText).slice(0, limit);
    if (this.kept.length === limit) this.ceiling = this.kept.at(-1) ?? null;
  }
}

export function provenance(ids: Iterable<string>) {
  const all = [...new Set(ids)].sort(compareText);
  return { ids: all.slice(0, policy.traffic.TRAFFIC_PROVENANCE_ID_LIMIT), total: all.length };
}

function track(
  accum: { tracking: Tracking; rowIds: IdSample; artifactIds: Set<string> },
  row: MetricRow,
) {
  if (accum.tracking === 'none') return;
  accum.rowIds.add(row.id);
  accum.artifactIds.add(row.source_artifact_id);
}

export class GscAccum {
  impressions = 0;
  clicks = 0;
  weighted = 0;
  positionImpressions = 0;
  hasRows = false;
  readonly rowIds: IdSample;
  readonly artifactIds = new Set<string>();
  readonly tracking: Tracking;

  constructor(tracking: Tracking = 'sampled') {
    this.tracking = tracking;
    this.rowIds = new IdSample(tracking === 'sampled');
  }

  add(row: MetricRow) {
    this.hasRows = true;
    const impressions = metricCount(row, 'impressions');
    this.impressions += impressions;
    this.clicks += metricCount(row, 'clicks');
    const position = numberOrNull(row.metrics?.position);
    if (position !== null) {
      this.weighted += position * impressions;
      this.positionImpressions += impressions;
    }
    track(this, row);
  }

  measures(observed = false) {
    return {
      impressions: observed && !this.hasRows ? null : this.impressions,
      clicks: observed && !this.hasRows ? null : this.clicks,
      ctr: this.impressions === 0 ? null : this.clicks / this.impressions,
      position: this.positionImpressions === 0 ? null : this.weighted / this.positionImpressions,
    };
  }
}

export class Ga4Accum {
  sessions = 0;
  engaged = 0;
  events = 0;
  hasRows = false;
  readonly rowIds: IdSample;
  readonly artifactIds = new Set<string>();
  readonly tracking: Tracking;

  constructor(tracking: Tracking = 'sampled') {
    this.tracking = tracking;
    this.rowIds = new IdSample(tracking === 'sampled');
  }

  add(row: MetricRow) {
    this.hasRows = true;
    this.sessions += metricCount(row, 'sessions');
    this.engaged += metricCount(row, 'engagedSessions');
    this.events += numberOrNull(row.metrics?.keyEvents) ?? 0;
    track(this, row);
  }

  measures() {
    return {
      sessions: this.hasRows ? this.sessions : null,
      engaged_sessions: this.hasRows ? this.engaged : null,
      key_events: this.hasRows ? this.events : null,
    };
  }
}

export function sourceFields(...accums: (GscAccum | Ga4Accum)[]) {
  const rows = {
    ids: provenance(accums.flatMap((a) => a.rowIds.ids())).ids,
    total: accums.reduce((sum, a) => sum + a.rowIds.total, 0),
  };
  const artifacts = provenance(accums.flatMap((a) => [...a.artifactIds]));
  const counts: Record<string, number> = {};
  if (rows.ids.length < rows.total) counts.source_metric_row_count = rows.total;
  if (artifacts.ids.length < artifacts.total) counts.source_artifact_count = artifacts.total;
  return { source_metric_row_ids: rows.ids, source_artifact_ids: artifacts.ids, counts };
}
