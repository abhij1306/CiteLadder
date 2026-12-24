import { asApiErrorCode } from '@citeladder/contracts/error-codes';
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';

import { linkDomain, normalizeDomain } from '../analysis/domains.ts';
import { citedDomain } from '../analysis/unresolved-sources.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { ApiError, notFound } from '../errors.ts';
import { chunksOf } from '../lists.ts';
import { compareText } from '../text-order.ts';
import type { Scope } from './reads.ts';
import { datasetView } from './views.ts';
import { fitsIndexKey } from '../db/index-key.ts';

const PARENT_KIND = 'referring_domains';
const DERIVED_KIND = 'citation_matches';
const ROW_KIND = 'citation_match';
const PARSER_VERSION = 'citation-match-1';
const MATCH_INSERT_CHUNK = 1000;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

type Citation = {
  id: string;
  audit_id: string;
  artifact_id: string;
  domain: string;
  url: string;
  resolved_url: string | null;
  canonical_url: string | null;
  title: string;
  classification: string;
  analyzer_version: string;
};

const citedUrl = (citation: Citation) =>
  citation.canonical_url || citation.resolved_url || citation.url;

function selectionHash(parentId: string, auditIds: string[], citationIds: string[]): string {
  return sha256(
    JSON.stringify({ audit_ids: auditIds, citation_ids: citationIds, parent_dataset_id: parentId }),
  );
}

function matchCoverage(
  parent: { coverage: string; truncated: boolean },
  matches: number,
  dropped: number,
) {
  if (parent.coverage === 'unknown') return 'unknown';
  if (parent.truncated || parent.coverage === 'partial' || dropped > 0) return 'partial';
  return matches > 0 ? 'complete' : 'empty';
}

async function linkedCitations(
  trx: Database,
  scope: Scope,
  { auditIds, linkingDomains }: { auditIds: string[]; linkingDomains: ReadonlySet<string> },
) {
  const citationIds: string[] = [];
  const matches: { citation: Citation; domain: string }[] = [];
  let dropped = 0;
  for (const auditId of auditIds) {
    const citations = await scope.workspace // NOSONAR
      .selectFrom(trx, 'citations')
      .select([
        'id',
        'audit_id',
        'artifact_id',
        citedDomain('citations').as('domain'),
        'url',
        'resolved_url',
        'canonical_url',
        'title',
        'classification',
        'analyzer_version',
      ])
      .where('audit_id', '=', auditId)
      .orderBy('id')
      .execute();
    for (const citation of citations) {
      citationIds.push(citation.id);
      const domain = normalizeDomain(
        linkDomain({ url: citedUrl(citation), domain: citation.domain }),
      );
      if (!linkingDomains.has(domain)) continue;
      if (fitsIndexKey(citedUrl(citation))) matches.push({ citation, domain });
      else dropped++;
    }
  }
  return { citationIds: citationIds.toSorted(compareText), matches, dropped };
}

export function deriveCitationMatches(
  db: Database,
  scope: Scope,
  parentDatasetId: string,
  auditIds: readonly string[],
) {
  return inTransaction(db, async (trx) => {
    const parent = await scope.workspace
      .selectFrom(trx, 'search_intelligence_datasets')
      .selectAll()
      .where('project_id', '=', scope.projectId)
      .where('id', '=', parentDatasetId)
      .where('dataset_kind', '=', PARENT_KIND)
      .where('status', '=', 'published')
      .forUpdate()
      .executeTakeFirst();
    if (parent === undefined) throw notFound('Published referring-domain dataset');

    const selected = [...new Set(auditIds.map((id) => id.toLowerCase()))].sort(compareText);
    const audits = await scope.workspace
      .selectFrom(trx, 'audits')
      .select('id')
      .where('project_id', '=', scope.projectId)
      .where('id', 'in', selected)
      .execute();
    if (audits.length !== selected.length)
      throw new ApiError(422, 'One or more visibility audits are unavailable', {
        code: asApiErrorCode('audit_not_found'),
      });

    const linking = await scope.workspace
      .selectFrom(trx, 'search_intelligence_rows')
      .select('domain')
      .where('project_id', '=', scope.projectId)
      .where('dataset_id', '=', parent.id)
      .where('domain', '!=', '')
      .execute();
    const linkingDomains = new Set(linking.map((row) => normalizeDomain(row.domain)));
    const { citationIds, matches, dropped } = await linkedCitations(trx, scope, {
      auditIds: selected,
      linkingDomains,
    });
    const scopeHash = selectionHash(parent.id, selected, citationIds);
    const researchScope = datasetView(parent).research_scope;
    const newest = await scope.workspace
      .selectFrom(trx, 'search_intelligence_datasets')
      .selectAll()
      .where('project_id', '=', scope.projectId)
      .where('dataset_kind', '=', DERIVED_KIND)
      .where('target_origin', '=', parent.target_origin)
      .where('comparison_origin', '=', parent.comparison_origin)
      .where(sql`provider_filters ->> 'research_scope'`, '=', researchScope)
      .where('status', '=', 'published')
      .orderBy('published_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (newest?.scope_hash === scopeHash) return datasetView(newest);

    const now = new Date();
    const derived = await trx
      .insertInto('search_intelligence_datasets')
      .values({
        id: randomUUID(),
        workspace_id: scope.workspace.workspaceId,
        project_id: scope.projectId,
        run_id: parent.run_id,
        parent_dataset_id: parent.id,
        dataset_kind: DERIVED_KIND,
        scope_hash: scopeHash,
        target_domain: parent.target_domain,
        target_hostname: parent.target_hostname,
        target_origin: parent.target_origin,
        comparison_origin: parent.comparison_origin,
        location_code: null,
        language_code: '',
        status: 'published',
        coverage: matchCoverage(parent, matches.length, dropped),
        requested_rows: citationIds.length,
        raw_rows_received: citationIds.length,
        unique_rows_saved: matches.length,
        provider_total: null,
        truncated: false,
        summary: JSON.stringify({
          selected_audits: selected.length,
          citations_reviewed: citationIds.length,
          matches: matches.length,
          referring_domains_compared: linkingDomains.size,
          referring_domains_total: parent.provider_total,
        }),
        provider_filters: JSON.stringify({
          audit_ids: selected,
          citation_ids: citationIds,
          research_scope: researchScope,
        }),
        parser_version: PARSER_VERSION,
        collection_started_at: now,
        collection_ended_at: now,
        published_at: now,
        created_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    for (const chunk of chunksOf(matches, MATCH_INSERT_CHUNK)) {
      await trx // NOSONAR
        .insertInto('search_intelligence_rows')
        .values(
          chunk.map(({ citation, domain }) => ({
            id: randomUUID(),
            workspace_id: scope.workspace.workspaceId,
            project_id: scope.projectId,
            dataset_id: derived.id,
            call_id: null,
            provider_row_key: sha256(citation.id),
            row_kind: ROW_KIND,
            keyword: '',
            domain,
            url: citedUrl(citation),
            intent: '',
            auxiliary: JSON.stringify({
              citation_id: citation.id,
              audit_id: citation.audit_id,
              artifact_id: citation.artifact_id,
              title: citation.title,
              classification: citation.classification,
              analyzer_version: citation.analyzer_version,
            }),
            created_at: now,
          })),
        )
        .execute();
    }
    return datasetView(derived);
  });
}
