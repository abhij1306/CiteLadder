import type { visibilitySourceUrlSchema } from '@citeladder/contracts/visibility-evidence';
import { sql, type NotNull } from 'kysely';
import type { z } from 'zod';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { latestReadings, pageEntities, readAt, readingPresences } from '../source-pages/reading.ts';
import { wireUtc, wireUtcOrNull, utcTextOf } from '../db/timestamps.ts';
import { chunked, groupBy } from '../lists.ts';
import { brandIdentities, identityKey } from './brand-identities.ts';
import { pageStanding } from './page-standing.ts';
import { earnedPageActions } from '../opportunities/earned-page-actions.ts';
import {
  authorizedSelection,
  citedAnswers,
  evidenceScope,
  type RunSelection,
} from './selection.ts';
import { compareText } from '../text-order.ts';

const limits = {
  prompts: policy.visibility.source_url_max_prompts,
  brands: policy.visibility.source_url_max_brands,
};

export type SourceUrlDetail = z.input<typeof visibilitySourceUrlSchema>;

type CitedRow = {
  analysis_id: string;
  logical_engine: string | null;
  transport_model: string | null;
  observed_at: string;
  prompt_text: string;
  topic: string | null;
  prompt_key: string;
  title: string;
  url_hash: string | null;
};

function citedRows(
  db: Database,
  selection: RunSelection,
  url: string,
): Promise<readonly CitedRow[]> {
  return citedAnswers(db, selection, { url })
    .select([
      'citation.analysis_id',
      'citation.logical_engine',
      'citation.transport_model',
      utcTextOf(sql.ref('citation.observed_at')).as('observed_at'),
      'citation.prompt_text',
      'citation.topic',
      sql<string>`coalesce(citation.prompt_id::text, citation.prompt_text)`.as('prompt_key'),
      'citation.title',
      'citation.url_hash',
    ])
    .orderBy('citation.observed_at', 'desc')
    .orderBy('citation.id')
    .$narrowType<{
      analysis_id: NotNull;
      prompt_text: NotNull;
      title: NotNull;
    }>()
    .execute();
}

const distinct = (rows: readonly CitedRow[], key: keyof CitedRow) =>
  new Set(rows.map((row) => row[key])).size;

function engines(cited: readonly CitedRow[]): SourceUrlDetail['engines'] {
  return [
    ...groupBy(cited, (row) => JSON.stringify([row.logical_engine, row.transport_model])).values(),
  ]
    .map((rows) => ({
      logical_engine: rows[0].logical_engine || '',
      transport_model: rows[0].transport_model,
      retrievals: distinct(rows, 'analysis_id'),
    }))
    .sort(
      (left, right) =>
        right.retrievals - left.retrievals ||
        compareText(left.logical_engine, right.logical_engine) ||
        compareText(left.transport_model ?? '', right.transport_model ?? ''),
    );
}

function promptRows(cited: readonly CitedRow[]): SourceUrlDetail['prompt_rows'] {
  return [...groupBy(cited, (row) => JSON.stringify([row.prompt_text, row.topic])).values()]
    .map((rows) => ({
      prompt_text: rows[0].prompt_text || '',
      topic: rows[0].topic,
      responses: distinct(rows, 'analysis_id'),
      last_seen: wireUtc(rows[0].observed_at),
      engines: [...new Set(rows.flatMap((row) => row.logical_engine || []))].sort(compareText),
    }))
    .sort(
      (left, right) =>
        right.responses - left.responses || compareText(left.prompt_text, right.prompt_text),
    )
    .slice(0, limits.prompts);
}

async function mentionCounts(
  db: Database,
  workspaceId: string,
  analysisIds: readonly string[],
): Promise<{ kind: 'brand' | 'competitor'; name: string; responses: number }[]> {
  const found = await chunked([...analysisIds], (ids) =>
    db
      .selectFrom('brand_mentions')
      .where('workspace_id', '=', workspaceId)
      .where('analysis_id', 'in', ids)
      .select([
        sql<'brand' | 'competitor'>`'brand'`.as('kind'),
        'brand_name as name',
        'analysis_id',
      ])
      .union(
        db
          .selectFrom('competitor_mentions')
          .where('workspace_id', '=', workspaceId)
          .where('analysis_id', 'in', ids)
          .select([
            sql<'brand' | 'competitor'>`'competitor'`.as('kind'),
            'competitor_name as name',
            'analysis_id',
          ]),
      )
      .execute(),
  );
  return [...groupBy(found, (row) => JSON.stringify([row.kind, row.name])).values()].map(
    (rows) => ({ kind: rows[0].kind, name: rows[0].name, responses: rows.length }),
  );
}

async function brands(
  db: Database,
  selection: RunSelection,
  cited: readonly CitedRow[],
): Promise<SourceUrlDetail['brands']> {
  const [mentions, identities] = await Promise.all([
    mentionCounts(db, selection.workspaceId, [...new Set(cited.map((row) => row.analysis_id))]),
    brandIdentities(db, selection),
  ]);
  const ordered = mentions
    .filter((row) => row.name)
    .toSorted(
      (left, right) =>
        right.responses - left.responses ||
        compareText(left.name, right.name) ||
        compareText(left.kind, right.kind),
    )
    .slice(0, limits.brands);
  return ordered.map((entry) => {
    const identity = identities.get(identityKey(entry.name));
    return { ...entry, logo_url: identity?.logo_url ?? null, website: identity?.website ?? null };
  });
}

export async function pageSection(
  db: Database,
  scope: { workspaceId: string; projectId: string },
  urlHash: string | null | undefined,
): Promise<SourceUrlDetail['page']> {
  if (!urlHash) return null;
  const page = await db
    .selectFrom('source_pages')
    .select([
      'id',
      'url_hash',
      'inspection_state',
      'inspection_reason',
      'page_format',
      'page_format_method',
      'source_class',
      'registrable_domain',
    ])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('url_hash', '=', urlHash)
    .executeTakeFirst();
  if (!page) return null;
  const [{ reading, presences }, actions] = await Promise.all([
    latestReadings(db, scope, [page.id]).then(async (readings) => {
      const latest = readings.get(page.id);
      return {
        reading: latest,
        presences: latest
          ? ((await readingPresences(db, scope, [latest.id])).get(latest.id) ?? [])
          : [],
      };
    }),
    earnedPageActions(db, scope, [page.url_hash]),
  ]);
  const actionId = actions.get(page.url_hash)?.action_id;
  return {
    state: page.inspection_state,
    reason: page.inspection_reason,
    read_at: reading ? readAt(reading) : null,
    extracted_chars: reading?.extracted_chars ?? null,
    page_format: page.page_format,
    page_format_method: page.page_format_method,
    source_class: page.source_class,
    entities: reading ? pageEntities(reading, presences) : [],
    standing: pageStanding(page, reading, presences),
    action_id: actionId ?? null,
  };
}

export async function getSourceUrlDetail(
  db: Database,
  requested: RunSelection,
  url: string,
): Promise<SourceUrlDetail> {
  const selection = await authorizedSelection(db, requested);
  const [denominator, cited] = await Promise.all([
    evidenceScope(db, selection)
      .select(sql<number>`count(*)::int`.as('responses'))
      .executeTakeFirstOrThrow(),
    citedRows(db, selection, url),
  ]);
  const retrievals = distinct(cited, 'analysis_id');
  const urlHash = cited.reduce<string | null>(
    (last, row) => (row.url_hash !== null && row.url_hash > (last ?? '') ? row.url_hash : last),
    null,
  );
  const [brandRows, page] = await Promise.all([
    brands(db, selection, cited),
    pageSection(db, selection, urlHash),
  ]);
  return {
    url,
    title: cited.find((row) => row.title !== '')?.title ?? '',
    retrievals,
    citations: cited.length,
    responses: denominator.responses,
    citation_rate: retrievals ? cited.length / retrievals : null,
    prompts: distinct(cited, 'prompt_key'),
    first_seen: wireUtcOrNull(cited.at(-1)?.observed_at ?? null),
    last_seen: wireUtcOrNull(cited[0]?.observed_at ?? null),
    engines: engines(cited),
    prompt_rows: promptRows(cited),
    brands: brandRows,
    page,
  };
}
