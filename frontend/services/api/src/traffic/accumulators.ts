import { policy } from '../config.ts';
import { compareText } from '../text-order.ts';
import type { NonEmpty } from '../lists.ts';
import { ArtifactIndex, ArtifactSet } from './artifact-set.ts';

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

abstract class TrackedAccum {
  hasRows = false;
  readonly rowIds: IdSample;
  readonly artifactIds: ArtifactSet;
  readonly tracking: Tracking;

  constructor(tracking: Tracking = 'sampled', artifacts = new ArtifactIndex()) {
    this.tracking = tracking;
    this.artifactIds = new ArtifactSet(artifacts);
    this.rowIds = new IdSample(tracking === 'sampled');
  }

  protected track(row: MetricRow) {
    this.hasRows = true;
    if (this.tracking === 'none') return;
    this.rowIds.add(row.id);
    this.artifactIds.add(row.source_artifact_id);
  }
}

export class GscAccum extends TrackedAccum {
  impressions = 0;
  clicks = 0;
  weighted = 0;
  positionImpressions = 0;

  add(row: MetricRow) {
    this.track(row);
    const impressions = metricCount(row, 'impressions');
    this.impressions += impressions;
    this.clicks += metricCount(row, 'clicks');
    const position = numberOrNull(row.metrics?.position);
    if (position !== null) {
      this.weighted += position * impressions;
      this.positionImpressions += impressions;
    }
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

export class Ga4Accum extends TrackedAccum {
  sessions = 0;
  engaged = 0;
  events = 0;

  add(row: MetricRow) {
    this.track(row);
    this.sessions += metricCount(row, 'sessions');
    this.engaged += metricCount(row, 'engagedSessions');
    this.events += numberOrNull(row.metrics?.keyEvents) ?? 0;
  }

  measures() {
    return {
      sessions: this.hasRows ? this.sessions : null,
      engaged_sessions: this.hasRows ? this.engaged : null,
      key_events: this.hasRows ? this.events : null,
    };
  }
}

type Accums = readonly [GscAccum | Ga4Accum, (GscAccum | Ga4Accum)?];
const present = ([first, second]: Accums) => (second ? [first, second] : [first]);
const artifactsOf = ([first, second]: Accums) =>
  second ? first.artifactIds.union(second.artifactIds) : first.artifactIds;

export const sampledRowIds = (accums: Accums) =>
  provenance(present(accums).flatMap((a) => a.rowIds.ids())).ids;

export const sampledArtifactIds = (accums: Accums) => provenance(artifactsOf(accums)).ids;

export function sourceCounts(accums: Accums) {
  const rows = present(accums).reduce((sum, a) => sum + a.rowIds.total, 0);
  const artifacts = artifactsOf(accums).size;
  const counts: Record<string, number> = {};
  if (sampledRowIds(accums).length < rows) counts.source_metric_row_count = rows;
  if (artifacts > policy.traffic.TRAFFIC_PROVENANCE_ID_LIMIT)
    counts.source_artifact_count = artifacts;
  return counts;
}
