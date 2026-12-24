import { sql } from 'kysely';

import { citedDomain, citedSourceClass } from '../analysis/unresolved-sources.ts';
import type { Database } from '../db/database.ts';
import { wireUtc, utcText } from '../db/timestamps.ts';
import {
  authorizedSelection,
  citedAnswers,
  evidenceScope,
  observedAt,
  type RunSelection,
} from './selection.ts';
import { compareText } from '../text-order.ts';
import { policy } from '../config.ts';

export const SOURCE_SERIES_MAX_SERIES = 5;

export type SourceDimension = 'domain' | 'url';
export type SeriesGranularity = 'day' | 'week' | 'month';

type SourceSeriesPoint = { at: string; responses: number; share: number | null };
type SourceSeries = {
  key: string;
  owned: boolean;
  named: boolean;
  citations: number;
  points: SourceSeriesPoint[];
};
export type SourceSeriesResponse = {
  dimension: SourceDimension;
  granularity: string;
  buckets: string[];
  bucket_responses: number[];
  series: SourceSeries[];
  other: SourceSeriesPoint[] | null;
};

type SeriesRow = {
  key: string;
  bucket: string;
  owned: boolean;
  responses: number;
  citations: number;
};

type RankedSource = { key: string; owned: boolean; responses: number; citations: number };

function rankSources(rows: readonly SeriesRow[]): RankedSource[] {
  const ranked = new Map<string, RankedSource>();
  for (const { key, owned, responses, citations } of rows) {
    const source = ranked.get(key);
    ranked.set(key, {
      key,
      owned: owned || (source?.owned ?? false),
      responses: responses + (source?.responses ?? 0),
      citations: citations + (source?.citations ?? 0),
    });
  }
  return [...ranked.values()].sort(
    (left, right) => right.responses - left.responses || compareText(left.key, right.key),
  );
}

function namedSources(ranked: readonly RankedSource[], limit: number): Set<string> {
  const lines = policy.visibility.source_series_chart_lines;
  const leading = ranked.slice(0, limit);
  if (ranked.length <= Math.min(lines, limit)) return new Set(leading.map(({ key }) => key));
  const yours = leading.find((source) => source.owned);
  const ordered = yours ? [yours, ...leading.filter((source) => source !== yours)] : leading;
  return new Set(ordered.slice(0, lines - 1).map(({ key }) => key));
}

function densePoints(
  totals: ReadonlyMap<string, number>,
  counted: ReadonlyMap<string, number>,
): SourceSeriesPoint[] {
  return [...totals].map(([at, total]) => {
    const responses = counted.get(at) ?? 0;
    return { at, responses, share: total ? responses / total : null };
  });
}

export async function getSourceSeries(
  db: Database,
  requested: RunSelection,
  options: {
    dimension: SourceDimension;
    granularity: SeriesGranularity;
    domain: string | null;
    url?: string | null;
    sourceClass: string | null;
    limit: number;
  },
): Promise<SourceSeriesResponse> {
  const selection = await authorizedSelection(db, requested);
  const bucket = sql`date_trunc(${options.granularity}, ${observedAt}, 'UTC')`;
  const scope = evidenceScope(db, selection)
    .select(['ra.id as analysis_id', bucket.as('bucket')])
    .as('scope');
  const totalRows = await db
    .selectFrom(scope)
    .select([
      utcText(sql.ref('scope.bucket')).as('bucket'),
      sql<string>`count(distinct scope.analysis_id)`.as('responses'),
    ])
    .groupBy('scope.bucket')
    .execute();
  const empty = { dimension: options.dimension, granularity: options.granularity };
  if (totalRows.length === 0)
    return { ...empty, buckets: [], bucket_responses: [], series: [], other: null };
  const totals = new Map(
    totalRows
      .map((row) => [wireUtc(row.bucket!), Number(row.responses)] as const)
      .sort(([left], [right]) => compareText(left, right)),
  );
  const pages = options.dimension === 'url' || Boolean(options.domain);
  const site = citedDomain('citation');
  const key = options.dimension === 'url' ? sql<string>`citation.url` : site;
  const citedBucket = sql`date_trunc(${sql.lit(options.granularity)}, citation.observed_at, 'UTC')`;
  let counted = citedAnswers(db, selection, options).where(site, '!=', '');
  if (options.sourceClass) {
    counted = pages
      ? counted
          .innerJoin('source_pages as page', (join) =>
            join
              .onRef('page.url_hash', '=', 'citation.url_hash')
              .on('page.workspace_id', '=', selection.workspaceId)
              .on('page.project_id', '=', selection.projectId),
          )
          .where('page.page_format', '=', options.sourceClass)
      : counted.where(citedSourceClass('citation'), '=', options.sourceClass);
  }
  const responses = sql<string>`count(distinct citation.analysis_id)`.as('responses');
  const found = await counted
    .select([
      key.as('key'),
      utcText(citedBucket).as('bucket'),
      responses,
      sql<string>`count(citation.id)`.as('citations'),
      sql<boolean>`bool_or(citation.is_owned)`.as('owned'),
    ])
    .groupBy([key, citedBucket])
    .execute();
  const rows: SeriesRow[] = found.map((row) => ({
    key: row.key,
    bucket: wireUtc(row.bucket!),
    owned: row.owned,
    responses: Number(row.responses),
    citations: Number(row.citations),
  }));
  const limit = Math.max(1, Math.min(options.limit, SOURCE_SERIES_MAX_SERIES));
  const ranked = rankSources(rows);
  const named = namedSources(ranked, limit);
  const unnamed =
    named.size < ranked.length
      ? await counted
          .where(key, 'not in', [...named])
          .select([utcText(citedBucket).as('bucket'), responses])
          .groupBy(citedBucket)
          .execute()
      : null;
  const line = (counts: readonly { bucket: string; responses: number }[]) =>
    densePoints(totals, new Map(counts.map(({ bucket: at, responses: n }) => [at, n])));
  return {
    ...empty,
    buckets: [...totals.keys()],
    bucket_responses: [...totals.values()],
    series: ranked.slice(0, limit).map(({ responses: _responses, ...source }) => ({
      ...source,
      named: named.has(source.key),
      points: line(rows.filter((row) => row.key === source.key)),
    })),
    other:
      unnamed &&
      line(
        unnamed.map((row) => ({ bucket: wireUtc(row.bucket!), responses: Number(row.responses) })),
      ),
  };
}
