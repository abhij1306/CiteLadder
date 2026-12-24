import { citationClassificationSchema } from '@citeladder/contracts/audits';
import type { visibilityEvidenceResponseSchema } from '@citeladder/contracts/visibility-evidence';
import { sql } from 'kysely';
import type { z } from 'zod';

import { executionFrozenProvenance } from '../analysis/provenance.ts';
import { fanoutState, selectEvents } from '../analysis/fanout.ts';
import { citedDomain, citedSourceClass, hidesSources } from '../analysis/unresolved-sources.ts';
import type { Database } from '../db/database.ts';
import { wireUtcOf, wireUtcOrNull, utcText, utcTextOf } from '../db/timestamps.ts';
import { fromEpochMicros, type ParsedDatetime } from '../http/datetimes.ts';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
  InvalidCursorError,
} from '../http/keyset-cursor.ts';
import { parseUuid } from '../http/uuid.ts';
import { compareText } from '../text-order.ts';
import { brandIdentities, markOf, type BrandIdentity } from './brand-identities.ts';
import { runConfigurations } from './run-configurations.ts';
import {
  authorizedSelection,
  evidenceScope,
  selectedCohorts,
  selectedRuns,
  TrendQueryError,
  type RunSelection,
} from './selection.ts';

export type VisibilityEvidenceResponse = z.input<typeof visibilityEvidenceResponseSchema>;
type EvidenceItem = VisibilityEvidenceResponse['items'][number];

export type EvidenceFilters = {
  promptId: string | null;
  outcome: 'brand_absent' | 'uncited' | 'competitor_gap' | null;
  competitor: string | null;
  domain: string | null;
  url: string | null;
};

type Scope = ReturnType<typeof evidenceScope>;

export function applyFilters(base: Scope, filters: EvidenceFilters): Scope {
  let statement = base;
  if (filters.outcome === 'competitor_gap' && !filters.competitor) {
    throw new TrendQueryError('A competitor is required for a competitor gap');
  }
  if (filters.outcome === 'brand_absent' || filters.outcome === 'competitor_gap') {
    statement = statement.where('ra.brand_mentioned', '=', false);
  }
  if (filters.outcome === 'uncited') {
    statement = statement
      .where('ra.brand_mentioned', '=', true)
      .where('ra.owned_domain_cited', '=', false)
      .where(({ not }) => not(hidesSources('ra.id')));
  }
  if (filters.competitor) {
    const competitor = filters.competitor;
    statement = statement.where(({ exists, selectFrom }) =>
      exists(
        selectFrom('competitor_mentions as mention')
          .select('mention.id')
          .whereRef('mention.analysis_id', '=', 'ra.id')
          .where('mention.competitor_name', '=', competitor),
      ),
    );
  }
  if (filters.domain || filters.url) {
    statement = statement.where(({ exists, selectFrom }) => {
      let citation = selectFrom('citations as cited')
        .select('cited.id')
        .whereRef('cited.analysis_id', '=', 'ra.id');
      if (filters.domain) citation = citation.where(citedDomain('cited'), '=', filters.domain);
      if (filters.url) citation = citation.where('cited.url', '=', filters.url);
      return exists(citation);
    });
  }
  if (filters.promptId) {
    const promptId = filters.promptId;
    const frozenText = base
      .clearSelect()
      .select('snapshot.text')
      .where('snapshot.id', '=', promptId)
      .where('snapshot.prompt_id', 'is', null);
    statement = statement.where((eb) =>
      eb.or([
        eb('snapshot.prompt_id', '=', promptId),
        eb('snapshot.id', '=', promptId),
        eb.and([eb('snapshot.prompt_id', 'is', null), eb('snapshot.text', 'in', frozenText)]),
      ]),
    );
  }
  return statement;
}

const CURSOR_SCOPE = 'visibility-evidence';
const UTC_TEXT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/u;

function cursorPosition(
  cursor: string,
  filters: Record<string, unknown>,
): { createdAt: string; id: string } {
  try {
    const [createdAt, id] = decodeKeysetCursor(cursor, CURSOR_SCOPE, filters);
    const uuid = id === undefined ? null : parseUuid(id);
    if (createdAt === undefined || !UTC_TEXT.test(createdAt) || uuid === null) {
      throw new InvalidCursorError('invalid cursor');
    }
    return { createdAt, id: uuid };
  } catch (error) {
    if (error instanceof InvalidCursorError) {
      throw new TrendQueryError('Invalid evidence cursor for this selection');
    }
    throw error;
  }
}

function promptOptions(db: Database, selection: RunSelection, asOf: string) {
  let query = selectedRuns(db, selection)
    .innerJoin('audit_prompt_snapshots as snapshot', 'snapshot.audit_id', 'audit.id')
    .where('snapshot.cohort', 'in', [...selectedCohorts(selection.cohort)])
    .where('snapshot.created_at', '<=', sql<Date>`${asOf}::timestamptz`);
  if (selection.topicId) query = query.where('snapshot.topic_id', '=', selection.topicId);
  return query
    .select([
      sql<string>`coalesce(snapshot.prompt_id, snapshot.id)`.as('identity'),
      'snapshot.text',
    ])
    .distinct()
    .execute();
}

export async function getVisibilityEvidence(
  db: Database,
  requested: RunSelection,
  options: EvidenceFilters & { cursor: string | null; asOf: ParsedDatetime | null; limit: number },
): Promise<VisibilityEvidenceResponse> {
  const selection = await authorizedSelection(db, requested);
  if (options.asOf !== null && options.asOf.offsetSeconds === null) {
    throw new TrendQueryError("'as_of' must be timezone-aware");
  }
  const asOf = wireUtcOf(options.asOf ?? fromEpochMicros(BigInt(Date.now()) * 1000n));
  const base = evidenceScope(db, selection).where(
    'ra.created_at',
    '<=',
    sql<Date>`${asOf}::timestamptz`,
  );
  const promptChoices = await promptOptions(db, selection, asOf);
  const statement = applyFilters(base, options);
  const fingerprint = {
    workspace: selection.workspaceId,
    project: selection.projectId,
    audit: selection.auditId,
    audit_ids: [...(selection.auditIds ?? [])].sort(compareText),
    prompt: options.promptId,
    engine: selection.logicalEngine,
    topic: selection.topicId,
    from: selection.fromAt && wireUtcOf(selection.fromAt),
    to: selection.toAt && wireUtcOf(selection.toAt),
    cohort: selection.cohort,
    as_of: asOf,
    outcome: options.outcome,
    competitor: options.competitor,
    domain: options.domain,
    url: options.url,
  };
  const matched = statement
    .select([
      sql<number>`count(*) over ()::int`.as('total'),
      'ra.id as analysis_id',
      'ra.audit_id',
      'ra.task_id',
      'ra.artifact_id',
      'ra.prompt_index',
      'ra.repetition',
      'ra.logical_engine',
      'ra.transport_provider',
      'ra.transport_model',
      'ra.search_used',
      'ra.search_query_count',
      utcTextOf(sql.ref('ra.created_at')).as('created_at'),
      'snapshot.id as prompt_snapshot_id',
      'snapshot.prompt_id',
      'snapshot.text as prompt_text',
      utcText(sql.ref('audit.completed_at')).as('completed_at'),
    ])
    .as('matched');
  let page = db.selectFrom(matched).selectAll();
  if (options.cursor) {
    const position = cursorPosition(options.cursor, fingerprint);
    page = page.where(
      sql<boolean>`(matched.created_at, matched.analysis_id) < (${position.createdAt}, ${position.id}::uuid)`,
    );
  }
  const rows = await page
    .orderBy('created_at', 'desc')
    .orderBy('analysis_id', 'desc')
    .limit(options.limit + 1)
    .execute();
  const truncated = rows.length > options.limit;
  const shown = rows.slice(0, options.limit);
  const ids = shown.map((row) => row.analysis_id);
  const [tasks, artifactEvents, mentions, citations, configurations] = await Promise.all([
    taskRecords(
      db,
      selection.workspaceId,
      shown.map((row) => row.task_id),
    ),
    searchEventsByArtifact(
      db,
      selection.workspaceId,
      shown.map((row) => row.artifact_id),
    ),
    brandIdentities(db, selection).then((identities) =>
      mentionsByAnalysis(db, { workspaceId: selection.workspaceId, analysisIds: ids, identities }),
    ),
    citationsByAnalysis(db, selection.workspaceId, ids),
    runConfigurations(db, {
      workspaceId: selection.workspaceId,
      projectId: selection.projectId,
      auditIds: shown.map((row) => row.audit_id),
    }),
  ]);
  const prompts = new Map<string, string>();
  for (const option of promptChoices) prompts.set(option.identity, option.text);
  const last = shown.at(-1);
  return {
    items: shown.map((row) => {
      const task = tasks.get(row.task_id);
      const { events, source } = selectEvents(
        artifactEvents.get(row.artifact_id),
        task?.search_events,
      );
      const searchQueryCount = row.search_query_count ?? 0;
      const { queryTextAvailable, state } = fanoutState({
        events,
        searchUsed: Boolean(row.search_used),
        searchQueryCount,
        providerMetadata: { fanout_availability: task?.fanout_availability },
      });
      return {
        audit_id: row.audit_id,
        task_id: row.task_id,
        analysis_id: row.analysis_id,
        artifact_id: row.artifact_id,
        prompt_snapshot_id: row.prompt_snapshot_id,
        prompt_id: row.prompt_id,
        prompt_index: row.prompt_index,
        prompt_text: row.prompt_text || '',
        repetition: row.repetition,
        completed_at: wireUtcOrNull(row.completed_at),
        logical_engine: row.logical_engine,
        transport_provider: row.transport_provider,
        transport_model: row.transport_model,
        retrieval_enabled: executionFrozenProvenance({
          requestSnapshot: task?.request_snapshot,
          routeSnapshot: task?.provider_route_snapshot,
          auditConfiguration: configurations.get(row.audit_id),
        }),
        search_used: Boolean(row.search_used),
        search_query_count: searchQueryCount,
        query_text_available: queryTextAvailable,
        state,
        search_events: events,
        event_source: source,
        mentions: mentions.get(row.analysis_id) ?? [],
        citations: citations.get(row.analysis_id) ?? [],
      };
    }),
    truncated,
    ...(rows[0] ? { total: rows[0].total } : {}),
    as_of: asOf,
    next_cursor:
      truncated && last
        ? encodeKeysetCursor(CURSOR_SCOPE, fingerprint, [last.created_at, last.analysis_id])
        : null,
    prompt_options: [...prompts]
      .map(([id, label]) => ({ id, label }))
      .sort((left, right) => compareText(left.label, right.label)),
  };
}

async function taskRecords(db: Database, workspaceId: string, taskIds: readonly string[]) {
  if (taskIds.length === 0) return new Map<string, never>();
  const rows = await db
    .selectFrom('audit_tasks')
    .select([
      'id',
      'search_events',
      'request_snapshot',
      'provider_route_snapshot',
      sql<string | null>`provider_metadata->>'fanout_availability'`.as('fanout_availability'),
    ])
    .where('workspace_id', '=', workspaceId)
    .where('id', 'in', [...taskIds])
    .execute();
  return new Map(rows.map((row) => [row.id, row]));
}

async function searchEventsByArtifact(
  db: Database,
  workspaceId: string,
  artifactIds: readonly string[],
) {
  if (artifactIds.length === 0) return new Map<string, never>();
  const rows = await db
    .selectFrom('raw_response_artifacts')
    .select(['id', 'search_events'])
    .where('workspace_id', '=', workspaceId)
    .where('id', 'in', [...artifactIds])
    .execute();
  return new Map(rows.map((row) => [row.id, row.search_events]));
}

type Mention = EvidenceItem['mentions'][number];

async function mentionsByAnalysis(
  db: Database,
  {
    workspaceId,
    analysisIds,
    identities,
  }: {
    workspaceId: string;
    analysisIds: readonly string[];
    identities: ReadonlyMap<string, BrandIdentity>;
  },
): Promise<Map<string, Mention[]>> {
  const grouped = new Map<string, Mention[]>();
  if (analysisIds.length === 0) return grouped;
  const [brand, competitor] = await Promise.all([
    db
      .selectFrom('brand_mentions')
      .select([
        'analysis_id',
        'brand_name as name',
        'first_offset',
        'artifact_id',
        'analyzer_version',
      ])
      .where('workspace_id', '=', workspaceId)
      .where('analysis_id', 'in', [...analysisIds])
      .orderBy('created_at')
      .orderBy('id')
      .execute(),
    db
      .selectFrom('competitor_mentions')
      .select([
        'analysis_id',
        'competitor_name as name',
        'first_offset',
        'artifact_id',
        'analyzer_version',
      ])
      .where('workspace_id', '=', workspaceId)
      .where('analysis_id', 'in', [...analysisIds])
      .orderBy('created_at')
      .orderBy('id')
      .execute(),
  ]);
  for (const [kind, rows] of [
    ['brand', brand],
    ['competitor', competitor],
  ] as const) {
    for (const row of rows) {
      const list = grouped.get(row.analysis_id) ?? [];
      list.push({
        kind,
        name: row.name || '',
        ...markOf(identities, row.name || ''),
        first_offset: row.first_offset,
        artifact_id: row.artifact_id,
        analyzer_version: row.analyzer_version || '',
      });
      grouped.set(row.analysis_id, list);
    }
  }
  return grouped;
}

type Citation = EvidenceItem['citations'][number];

async function citationsByAnalysis(
  db: Database,
  workspaceId: string,
  analysisIds: readonly string[],
): Promise<Map<string, Citation[]>> {
  const grouped = new Map<string, Citation[]>();
  if (analysisIds.length === 0) return grouped;
  const rows = await db
    .selectFrom('citations')
    .select([
      'analysis_id',
      'ordinal',
      'url',
      'title',
      citedDomain('citations').as('domain'),
      'classification',
      citedSourceClass('citations').as('source_class'),
      'source_origin',
      'source_taxonomy_version',
      'is_owned',
      'is_unintended',
      'matched_competitor',
    ])
    .where('workspace_id', '=', workspaceId)
    .where('analysis_id', 'in', [...analysisIds])
    .orderBy('analysis_id')
    .orderBy('ordinal')
    .execute();
  for (const { analysis_id: analysisId, ...citation } of rows) {
    const list = grouped.get(analysisId) ?? [];
    list.push({
      ...citation,
      classification: citationClassificationSchema.parse(citation.classification),
    });
    grouped.set(analysisId, list);
  }
  return grouped;
}
