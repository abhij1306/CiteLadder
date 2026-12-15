import { randomUUID } from 'node:crypto';
import type { Selectable } from 'kysely';
import type { Database } from '../db/database.ts';
import type { Audits, BrandMentions } from '../generated/db-schema.ts';
import type { AuditTask } from '../queue/audit-queue.ts';
import { policy } from '../config.ts';
import { providerMetadataWithoutRawBody, record, jsonObjects } from '../db/json.ts';
import { scalarText } from '../text-order.ts';
import {
  cohortNamesBrand,
  namedByPrompt,
  scoreExecution,
  scoringConfig,
  classifyCitation,
  type ClassifiedCitation,
} from './scoring.ts';
import { assessEntities, brandNamed } from './entity-assessment.ts';
import {
  classifySourceDomain,
  classifySourceOrigin,
  profileOwner,
} from './opportunities/source-patterns.ts';
import { citationIdentity } from '../source-pages/identity.ts';
import { fanoutProjection } from './fanout.ts';
import { citationOrigin, withInlineLinks } from './inline-citations.ts';
import { answerAds, persistAds } from './ads.ts';
import { answerFormatColumns } from './answer-formats.ts';
import { firstNamed, firstNamedColumns } from './win-rate.ts';

function retrievedIdentity(url: string) {
  const { resolved_url: _resolved, ...identity } = citationIdentity(url);
  return identity;
}

function citationClassification(classified: ClassifiedCitation) {
  if (classified.is_owned) return 'owned';
  if (classified.is_unintended) return 'unintended';
  return classified.matched_competitor ? 'competitor' : 'third_party';
}

async function scoredArtifact(
  db: Database,
  { task, audit, artifactId }: { task: AuditTask; audit: Selectable<Audits>; artifactId: string },
) {
  const artifact = await db
    .selectFrom('raw_response_artifacts')
    .select([
      'answer_text',
      'citations',
      'retrieved_sources',
      'search_events',
      'search_used',
      providerMetadataWithoutRawBody('provider_metadata'),
    ])
    .where('id', '=', artifactId)
    .where('audit_id', '=', audit.id)
    .where('task_id', '=', task.id)
    .executeTakeFirstOrThrow();
  const snapshot = await db
    .selectFrom('audit_prompt_snapshots')
    .select(['cohort', 'text'])
    .where('id', '=', task.prompt_snapshot_id)
    .where('audit_id', '=', audit.id)
    .executeTakeFirstOrThrow();
  const config = scoringConfig(audit.configuration),
    metadata = record(artifact.provider_metadata);
  const citations = withInlineLinks(
    jsonObjects(artifact.citations ?? [], 'artifact.citations'),
    artifact.answer_text,
  );
  const retrieved =
    artifact.retrieved_sources === null
      ? null
      : jsonObjects(artifact.retrieved_sources, 'artifact.retrieved_sources');
  const score = {
    ...scoreExecution({
      config,
      answerText: artifact.answer_text,
      promptText: snapshot.text,
      promptNamesBrand: cohortNamesBrand(snapshot.cohort),
      citations,
      searchEvents: jsonObjects(artifact.search_events ?? [], 'artifact.search_events'),
      searchUsed: artifact.search_used,
      queryTextAvailable:
        metadata.query_text_available === undefined ? true : Boolean(metadata.query_text_available),
    }),
    cohort: snapshot.cohort,
  };
  return { artifact, snapshot, config, citations, retrieved, score };
}

type Provenance = Pick<
  Selectable<BrandMentions>,
  'workspace_id' | 'audit_id' | 'analysis_id' | 'artifact_id' | 'analyzer_version' | 'created_at'
>;
type Scored = Awaited<ReturnType<typeof scoredArtifact>>;
type Derived = { provenance: Provenance; config: Scored['config'] };

async function persistMentions(
  db: Database,
  { provenance, score, config }: Derived & Pick<Scored, 'score'>,
) {
  if (score.brand_mentioned)
    await db
      .insertInto('brand_mentions')
      .values({
        ...provenance,
        id: randomUUID(),
        brand_name: config.brandName,
        first_offset: score.brand_first_offset,
      })
      .execute();
  if (score.competitors_mentioned.length)
    await db
      .insertInto('competitor_mentions')
      .values(
        score.competitors_mentioned.map((name) => ({
          ...provenance,
          id: randomUUID(),
          competitor_name: name,
          first_offset: score.competitor_first_offsets[name] ?? null,
        })),
      )
      .execute();
}

async function persistCitations(
  db: Database,
  { provenance, citations, config }: Derived & Pick<Scored, 'citations'>,
) {
  if (citations.length)
    await db
      .insertInto('citations')
      .values(
        citations.map((citation, ordinal) => {
          const classified = classifyCitation(citation, config),
            resolved = scalarText(citation.resolved_url).trim(),
            profile = profileOwner(resolved || scalarText(citation.url), config);
          return {
            ...provenance,
            id: randomUUID(),
            ordinal: typeof citation.ordinal === 'number' ? citation.ordinal : ordinal,
            url: scalarText(citation.url),
            title: scalarText(citation.title),
            citation_origin: citationOrigin(citation),
            domain: classified.domain,
            classification: citationClassification(classified),
            source_class: classifySourceDomain(
              classified.domain,
              classified.is_owned || profile.owned,
              classified.matched_competitor ?? profile.competitor,
            ),
            source_origin: classifySourceOrigin(classified.domain),
            source_taxonomy_version: policy.opportunity.source_patterns.SOURCE_TAXONOMY_VERSION,
            is_owned: classified.is_owned,
            is_unintended: classified.is_unintended,
            matched_competitor: classified.matched_competitor,
            ...citationIdentity(resolved || scalarText(citation.url), Boolean(resolved)),
          };
        }),
      )
      .execute();
}

async function persistRetrievedSources(
  db: Database,
  { provenance, retrieved, config }: Derived & Pick<Scored, 'retrieved'>,
) {
  if (retrieved?.length)
    await db
      .insertInto('retrieved_sources')
      .values(
        retrieved.map((source, ordinal) => {
          const classified = classifyCitation(source, config);
          return {
            ...provenance,
            id: randomUUID(),
            ordinal: typeof source.ordinal === 'number' ? source.ordinal : ordinal,
            url: scalarText(source.url),
            title: scalarText(source.title),
            domain: classified.domain,
            is_owned: classified.is_owned,
            ...retrievedIdentity(scalarText(source.url)),
          };
        }),
      )
      .execute();
}

export async function analyzeResponse(
  db: Database,
  task: AuditTask,
  audit: Selectable<Audits>,
  artifactId: string,
) {
  const existing = await db
    .selectFrom('response_analyses')
    .selectAll()
    .where('workspace_id', '=', task.workspace_id)
    .where('audit_id', '=', audit.id)
    .where('task_id', '=', task.id)
    .executeTakeFirst();
  if (existing) {
    if (existing.artifact_id !== artifactId) throw new Error('Analysis artifact mismatch');
    return null;
  }
  const { artifact, snapshot, config, citations, retrieved, score } = await scoredArtifact(db, {
    task,
    audit,
    artifactId,
  });
  const at = new Date(),
    id = randomUUID(),
    versions = policy.audits.analysis,
    assessed = assessEntities(artifact.answer_text, config),
    assessments = namedByPrompt(cohortNamesBrand(snapshot.cohort), artifact.answer_text)
      ? brandNamed(assessed)
      : assessed,
    ads = answerAds({
      id: task.id,
      logical_engine: task.logical_engine,
      providerMetadata: artifact.provider_metadata,
    });
  await db
    .insertInto('response_analyses')
    .values({
      id,
      workspace_id: task.workspace_id,
      audit_id: audit.id,
      task_id: task.id,
      artifact_id: artifactId,
      analyzer_version: versions.analyzer_version,
      scoring_rule_version: versions.scoring_rule_version,
      logical_engine: task.logical_engine,
      transport_provider: task.transport_provider,
      transport_model: task.transport_model,
      prompt_index: task.prompt_index,
      repetition: task.repetition,
      prompt_class: score.prompt_class,
      cohort: snapshot.cohort,
      brand_mentioned: score.brand_mentioned,
      brand_first_offset: score.brand_first_offset,
      owned_domain_cited: score.owned_domain_cited,
      owned_citation_count: score.owned_citation_count,
      unintended_domain_cited: score.unintended_domain_cited,
      citation_count: score.citation_count,
      search_used: score.search_used,
      search_query_count: score.search_query_count,
      ...fanoutProjection({
        artifactEvents: artifact.search_events,
        taskEvents: task.search_events,
        searchUsed: score.search_used,
        searchQueryCount: score.search_query_count,
        providerMetadata: task.provider_metadata,
      }),
      ...answerFormatColumns({
        logicalEngine: task.logical_engine,
        providerMetadata: artifact.provider_metadata,
      }),
      ads_parser_version: ads ? policy.audits.ads_versions.parser_version : null,
      avg_position: score.brand_position,
      ...firstNamedColumns(
        firstNamed({
          brandName: config.brandName,
          brandOffset: score.brand_first_offset,
          competitorOffsets: score.competitor_first_offsets,
        }),
      ),
      score: JSON.stringify(score),
      entity_assessments: JSON.stringify(assessments),
      retrieval_observed: retrieved !== null,
      created_at: at,
    })
    .execute();
  const provenance = {
    workspace_id: task.workspace_id,
    audit_id: audit.id,
    analysis_id: id,
    artifact_id: artifactId,
    analyzer_version: versions.analyzer_version,
    created_at: at,
  };
  await persistMentions(db, { provenance, score, config });
  await persistCitations(db, { provenance, citations, config });
  await persistRetrievedSources(db, { provenance, retrieved, config });
  if (ads)
    await persistAds(db, {
      workspaceId: task.workspace_id,
      projectId: audit.project_id,
      auditId: audit.id,
      taskId: task.id,
      artifactId,
      config,
      ads,
      at,
    });
  await db
    .updateTable('audit_tasks')
    .set({ score: JSON.stringify(score) })
    .where('workspace_id', '=', task.workspace_id)
    .where('audit_id', '=', audit.id)
    .where('id', '=', task.id)
    .execute();
  return { analysisId: id, assessments };
}
