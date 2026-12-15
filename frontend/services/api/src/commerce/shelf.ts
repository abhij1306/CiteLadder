import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sql, type Selectable } from 'kysely';
import type { SettingSource } from '../config/settings.ts';
import type { Database } from '../db/database.ts';
import type { Audits, Json } from '../generated/db-schema.ts';
import { parseShoppingResults } from '../search-surfaces/scraper-parsing.ts';
import { providerMetadataWithoutRawBody, record, strings } from '../db/json.ts';
import type { AuditTask } from '../queue/audit-queue.ts';
import type { DeriveExecution, ExecutionResult } from '../audits/result-persistence.ts';
import { deriveExecution } from '../audits/derivation.ts';
import { auditPolicy } from '../audits/config.ts';
import { createModelGateway, gatewaySettings } from '../models/gateway.ts';
import { budget, spendBudget } from '../abuse/usage.ts';
import { meterFor, type Meter } from '../models/metering.ts';
import { findOrCreateCandidate, type Candidate } from './competitor-identity.ts';
import { answerProductCards } from './answer-cards.ts';
import { cardSeller, NO_RATING, observedRating } from './card-facts.ts';
import {
  holderFields,
  insertObservation,
  recordCard,
  type Pass,
  type PassContext,
  type StoredAnswer,
  type Versions,
} from './shelf-records.ts';
import { loadRevision, type ShelfTargetRef } from './catalog-revisions.ts';
import { ownedHosts } from './discovery-validation.ts';
import {
  boundedText,
  frozenTargetSchema,
  NO_MATCH,
  observedPrice,
  prepareRecommendations,
  resolvedBatchSchema,
  resolvedCompetitorUrl,
  NO_PRICE,
  sellerMerchant,
  shelfPolicy,
  type PreparedAnswer,
  type PreparedRecommendation,
  type ShelfCatalog,
  type ShelfMatch,
  type ShelfResolver,
} from './shelf-parsing.ts';
import {
  creditedHolders,
  matchRecommendation,
  namedBrand,
  ownProduct,
  type BrandRules,
} from './shelf-names.ts';
import { frozenEntityPolicies } from '../analysis/entity-matching.ts';

export function frozenShelfIds(frozen: Record<string, unknown>) {
  return strings(frozen.prompt_target_ids).filter((id) => z.uuid().safeParse(id).success);
}
export function frozenRevisionId(configuration: unknown): string | null {
  const parsed = z.uuid().safeParse(record(record(configuration).commerce_catalog).revision_id);
  return parsed.success ? parsed.data : null;
}
export type MeterableShelfResolver = {
  model: string;
  resolve(spans: string[], meter: Meter): Promise<unknown>;
};
export function configuredShelfResolver(
  env: SettingSource = process.env,
  signal?: AbortSignal,
): MeterableShelfResolver | undefined {
  try {
    const gateway = createModelGateway(gatewaySettings(env));
    return {
      model: gateway.model,
      resolve: async (spans, meter) =>
        (
          await meter
            .gateway(gateway, 'commerce_shelf')
            .structured(
              'Extract every product and every brand these numbered answer spans name as something a buyer could choose, recommended or not. Set span to the index of the span that names it. For a named product set kind to product, title to the product name without the brand, and brand to its maker. For a brand named without a product set kind to brand and title and brand to the brand name. Leave out stores, marketplaces, publications and reviewers. Keep product identity separate from merchant and citation URLs. Set product_url only when a URL written in that span identifies the product page; set merchant_url only for a seller link. Omit anything you are uncertain about.',
              JSON.stringify({ spans: spans.map((text, index) => ({ index, text })) }),
              resolvedBatchSchema,
              signal,
            )
        ).value,
    };
  } catch {
    return undefined;
  }
}

function meteredResolver(
  db: Database,
  workspaceId: string,
  resolver: MeterableShelfResolver | null | undefined,
): ShelfResolver | undefined {
  if (!resolver) return undefined;
  return {
    model: resolver.model,
    resolve: async (spans) => {
      await spendBudget(db, budget('agent_provider_call', process.env), workspaceId);
      return resolver.resolve(spans, meterFor(db, workspaceId));
    },
  };
}

async function observedCandidate(
  db: Database,
  ctx: PassContext,
  { span, resolved }: PreparedRecommendation,
  matched: ShelfMatch,
  evidence: { answerText: string; sourceUrls: string[] },
) {
  if (matched.product || matched.competitor || resolved?.kind !== 'product') return null;
  if (ownProduct(resolved, { brands: ctx.ownBrands, catalog: ctx.catalog })) return null;
  const url = resolvedCompetitorUrl(resolved.product_url, {
    answer: evidence.answerText,
    citations: evidence.sourceUrls,
    ownedHosts: ctx.owned,
  });
  return findOrCreateCandidate(
    db,
    ctx,
    ctx.target,
    {
      title: resolved.title,
      brand: resolved.brand,
      evidence: {
        observation_text: boundedText(span.text, shelfPolicy.span_chars),
        resolved_product_url: url ?? '',
        merchant_url: resolved.merchant_url,
      },
    },
    url ?? '',
  );
}
const sellerHosts = (pass: Pass, matched: ShelfMatch) => {
  const page = matched.product?.canonical_url ?? matched.competitor?.canonical_url ?? '';
  return [...pass.owned, ...(URL.canParse(page) ? [new URL(page).hostname] : [])];
};
const quotedName = (resolved: PreparedRecommendation['resolved'], matched: ShelfMatch) =>
  resolved?.title ?? matched.product?.name ?? matched.competitor?.product_name ?? '';
function lineFacts(
  pass: Pass,
  { span, resolved, shared }: Pick<PreparedRecommendation, 'span' | 'resolved' | 'shared'>,
  evidence: {
    matched: ShelfMatch;
    mention: string;
    answerText: string;
    sourceUrls: string[];
    citations: { url: string }[];
  },
) {
  const price = shared
    ? NO_PRICE
    : observedPrice(span.text, pass.locale, quotedName(resolved, evidence.matched));
  const single = Boolean(resolved) && !shared && !evidence.mention;
  const rating = single ? observedRating(span.text) : NO_RATING;
  const merchant = sellerMerchant(resolved?.merchant_url ?? '', {
    answer: evidence.answerText,
    citations: [...evidence.sourceUrls, ...evidence.citations.map((citation) => citation.url)],
    sellerHosts: sellerHosts(pass, evidence.matched),
  });
  return {
    observed_price: price.price === null ? null : String(price.price),
    observed_currency: price.currency,
    merchant_url: merchant.url,
    merchant_domain: merchant.domain,
    observed_merchant_name: (single && boundedText(cardSeller(span.text), 255)) || null,
    observed_rating: rating.rating === null ? null : String(rating.rating),
    observed_review_count: rating.reviews,
  };
}
async function recordObservation(
  db: Database,
  pass: Pass,
  { span, resolved, model, outcome, shared }: PreparedRecommendation,
  evidence: {
    matched: ShelfMatch;
    candidate: Candidate | null;
    mention: string;
    title: string;
    artifactId: string;
    answerText: string;
    sourceUrls: string[];
    citations: { id: string; url: string }[];
  },
) {
  const { matched, candidate, mention, title, artifactId, citations } = evidence;
  const id = await insertObservation(db, pass, {
    artifactId,
    slot: {
      ...holderFields(matched, candidate, {
        title: resolved?.title ?? '',
        brand: resolved?.brand ?? '',
        mention,
      }),
      observed_title: boundedText(title, 512),
      ...lineFacts(pass, { span, resolved, shared }, evidence),
      model_version: model,
      resolver_outcome: outcome,
      resolver_template_version: model ? pass.versions.resolver : null,
      rank: span.rank,
      order_observable: span.orderObservable,
      surface_kind: 'recommendation',
    },
  });
  const linked = citations.filter((citation) => citation.url && span.text.includes(citation.url));
  if (linked.length)
    await db
      .insertInto('commerce_observation_citations')
      .values(
        linked.map((citation) => ({
          id: randomUUID(),
          workspace_id: pass.workspaceId,
          observation_id: id,
          citation_id: citation.id,
        })),
      )
      .execute();
}

function brandMention(
  { span, resolved }: PreparedRecommendation,
  matched: ShelfMatch,
  ctx: Pick<PassContext, 'catalog' | 'brands' | 'ownBrands'>,
) {
  if (resolved?.kind === 'brand') return resolved.brand || resolved.title;
  if (matched.product || matched.competitor) return '';
  if (!resolved) return namedBrand(span.text, ctx.catalog, ctx.brands);
  const own = ownProduct(resolved, { brands: ctx.ownBrands, catalog: ctx.catalog });
  return own ? resolved.brand || (ctx.ownBrands[0] ?? '') : '';
}
export function itemMatch(
  { span, resolved, outcome }: PreparedRecommendation,
  catalog: ShelfCatalog,
  rules: BrandRules,
): ShelfMatch {
  if (resolved?.kind === 'brand' || outcome === 'omitted') return NO_MATCH;
  if (!resolved) return matchRecommendation(span.text, catalog, rules);
  if (!resolved.brand)
    return matchRecommendation(
      `${resolved.title} ${resolved.product_url} ${span.text}`,
      catalog,
      rules,
    );
  return matchRecommendation(
    `${resolved.brand} ${resolved.title} ${resolved.product_url}`,
    catalog,
  );
}

async function recordItem(
  trx: Database,
  pass: Pass,
  evidence: {
    item: PreparedRecommendation;
    answer: StoredAnswer;
    sourceUrls: string[];
    citations: { id: string; url: string }[];
  },
) {
  const { item, answer, sourceUrls, citations } = evidence;
  const matched = itemMatch(item, pass.catalog, pass.brands);
  const mention = brandMention(item, matched, pass);
  const candidate = await observedCandidate(trx, pass, item, matched, {
    answerText: answer.answerText,
    sourceUrls,
  });
  const named = item.resolved !== null || matched !== NO_MATCH || mention;
  if (!pass.target && !named) return;
  const title =
    item.resolved?.title ?? matched.product?.name ?? matched.competitor?.product_name ?? mention;
  for (const holder of creditedHolders(matched))
    await /* NOSONAR */ recordObservation(trx, pass, item, {
      matched: holder,
      candidate,
      mention,
      title,
      artifactId: answer.artifactId,
      answerText: answer.answerText,
      sourceUrls,
      citations,
    });
}

async function recordPass(
  trx: Database,
  ctx: PassContext,
  answer: StoredAnswer,
  prepared: PreparedAnswer,
): Promise<boolean> {
  const inserted = await trx
    .insertInto('commerce_match_passes')
    .values({
      id: randomUUID(),
      workspace_id: ctx.workspaceId,
      project_id: ctx.projectId,
      audit_id: ctx.auditId,
      task_id: ctx.taskId,
      artifact_id: answer.artifactId,
      catalog_revision_id: ctx.revisionId,
      target_kind: ctx.target?.target_kind ?? null,
      target_id: ctx.target?.target_id ?? null,
      parser_version: ctx.versions.parser,
      matcher_version: ctx.versions.matcher,
      mode: 'live',
      created_at: new Date(),
    })
    .onConflict((conflict) =>
      ctx.revisionId === null
        ? conflict
            .columns(['artifact_id', 'parser_version', 'matcher_version'])
            .where('catalog_revision_id', 'is', null)
            .doNothing()
        : conflict
            .columns(['artifact_id', 'catalog_revision_id', 'parser_version', 'matcher_version'])
            .where('catalog_revision_id', 'is not', null)
            .doNothing(),
    )
    .returning('id')
    .executeTakeFirst();
  if (!inserted) return false;
  const pass: Pass = { ...ctx, passId: inserted.id };
  if (prepared.extraction)
    await trx
      .insertInto('commerce_answer_extractions')
      .values({
        id: randomUUID(),
        workspace_id: ctx.workspaceId,
        project_id: ctx.projectId,
        artifact_id: answer.artifactId,
        resolver_template_version: ctx.versions.resolver,
        model_version: prepared.extraction.model,
        spans: JSON.stringify(prepared.extraction.spans),
        items: JSON.stringify(prepared.extraction.items),
        created_at: new Date(),
      })
      .onConflict((conflict) =>
        conflict.columns(['artifact_id', 'resolver_template_version']).doNothing(),
      )
      .execute();
  const citations = await trx
    .selectFrom('citations')
    .select(['id', 'url'])
    .where('workspace_id', '=', ctx.workspaceId)
    .where('audit_id', '=', ctx.auditId)
    .where('artifact_id', '=', answer.artifactId)
    .execute();
  const sourceUrls = Array.isArray(answer.citations)
    ? answer.citations
        .map((value) => record(value).url)
        .filter((value): value is string => typeof value === 'string')
    : [];
  for (const item of prepared.recommendations)
    await /* NOSONAR */ recordItem(trx, pass, { item, answer, sourceUrls, citations });
  const cards = [
    ...parseShoppingResults(record(answer.providerMetadata).raw_response).map((card) => ({
      card,
      nameOnly: false,
    })),
    ...answerProductCards(answer.answerProducts).map((card) => ({ card, nameOnly: true })),
  ];
  for (const { card, nameOnly } of cards)
    await /* NOSONAR */ recordCard(trx, pass, { card, answer, nameOnly });
  return true;
}

const targetRefSchema = z.object({
  target_kind: z.enum(['product', 'category']),
  target_id: z.uuid(),
});
async function promptTarget(
  db: Database,
  audit: Selectable<Audits>,
  promptSnapshotId: string,
): Promise<ShelfTargetRef | null> {
  const ids = frozenShelfIds(record(record(audit.configuration).commerce_measurement));
  if (!ids.length) return null;
  const target = await db
    .selectFrom('commerce_prompt_targets as c')
    .innerJoin('audit_prompt_snapshots as s', 's.prompt_id', 'c.prompt_id')
    .select(['c.target_kind', 'c.target_id'])
    .where('c.workspace_id', '=', audit.workspace_id)
    .where('c.project_id', '=', audit.project_id)
    .where('c.id', 'in', ids)
    .where('s.audit_id', '=', audit.id)
    .where('s.id', '=', promptSnapshotId)
    .executeTakeFirst();
  const parsed = targetRefSchema.safeParse(target);
  return parsed.success ? parsed.data : null;
}
function auditLocale(audit: Selectable<Audits>) {
  const config = record(audit.configuration);
  return [config.language_code, config.country_code]
    .filter((value) => typeof value === 'string' && value)
    .join('-');
}
const frozenString = (frozen: Record<string, unknown>, key: string, fallback: string) => {
  const value = frozen[key];
  return typeof value === 'string' ? value : fallback;
};
export function frozenVersions(frozen: Record<string, unknown>): Versions {
  const current = auditPolicy.commerce_versions;
  return {
    parser: frozenString(frozen, 'parser_version', current.parser_version),
    matcher: frozenString(frozen, 'matcher_version', current.matcher_version),
    resolver: frozenString(frozen, 'resolver_template_version', current.resolver_template_version),
  };
}

type ShelfTask = Pick<AuditTask, 'id' | 'workspace_id' | 'audit_id' | 'prompt_snapshot_id'>;

async function liveContext(
  db: Database,
  task: ShelfTask,
  audit: Selectable<Audits>,
): Promise<PassContext | null> {
  const config = record(audit.configuration);
  const scope = { workspaceId: task.workspace_id, projectId: audit.project_id };
  const revisionId = frozenRevisionId(config);
  const base = {
    workspaceId: task.workspace_id,
    projectId: audit.project_id,
    auditId: audit.id,
    taskId: task.id,
    revisionId,
    locale: auditLocale(audit),
    brands: frozenEntityPolicies(config),
    ownBrands: typeof config.brand_name === 'string' ? [config.brand_name] : [],
  };
  const target = await promptTarget(db, audit, task.prompt_snapshot_id);
  if (target) {
    const frozen = record(config.commerce_measurement);
    const values = Array.isArray(frozen.targets) ? frozen.targets : [];
    const parsed = frozenTargetSchema.safeParse(
      values.find((value) => {
        const row = record(value);
        return row.kind === target.target_kind && row.id === target.target_id;
      }),
    );
    if (!parsed.success) return null;
    return {
      ...base,
      target,
      catalog: parsed.data,
      versions: frozenVersions(frozen),
      owned: await ownedHosts(db, scope),
    };
  }
  if (!revisionId) return null;
  const revision = await loadRevision(db, scope, revisionId);
  if (!revision) return null;
  return {
    ...base,
    target: null,
    catalog: revision.identity,
    versions: frozenVersions(record(config.commerce_catalog)),
    owned: await ownedHosts(db, scope),
  };
}

export async function prepareShelfExecution(
  db: Database,
  task: ShelfTask,
  result: Pick<ExecutionResult, 'answer_text'>,
  resolver: MeterableShelfResolver | null | undefined = undefined,
): Promise<DeriveExecution> {
  const audit = await db
    .selectFrom('audits')
    .selectAll()
    .where('workspace_id', '=', task.workspace_id)
    .where('id', '=', task.audit_id)
    .executeTakeFirstOrThrow();
  const ctx = await liveContext(db, task, audit);
  if (!ctx) return deriveExecution;
  const prepared = await prepareRecommendations(result.answer_text, {
    resolver: meteredResolver(
      db,
      task.workspace_id,
      resolver === undefined ? configuredShelfResolver() : resolver,
    ),
  });
  return async (trx, current, lockedAudit, artifactId) => {
    await deriveExecution(trx, current, lockedAudit, artifactId);
    if (
      current.id !== task.id ||
      lockedAudit.id !== audit.id ||
      current.workspace_id !== task.workspace_id
    )
      throw new Error('Commerce execution scope mismatch');
    const existing = await trx
      .selectFrom('commerce_match_passes')
      .select('artifact_id')
      .where('workspace_id', '=', task.workspace_id)
      .where('audit_id', '=', audit.id)
      .where('task_id', '=', task.id)
      .where('catalog_revision_id', ctx.revisionId === null ? 'is' : '=', ctx.revisionId)
      .where('parser_version', '=', ctx.versions.parser)
      .where('matcher_version', '=', ctx.versions.matcher)
      .executeTakeFirst();
    if (existing) {
      if (existing.artifact_id !== artifactId) throw new Error('Commerce artifact mismatch');
      return;
    }
    const artifact = await trx
      .selectFrom('raw_response_artifacts')
      .select([
        'answer_text',
        'citations',
        providerMetadataWithoutRawBody('provider_metadata'),
        sql<Json | null>`coalesce(provider_metadata #> '{raw_body,body,inlineProducts}',
          provider_metadata #> '{raw_body,body,aioverview,inlineProducts}')`.as('answer_products'),
        'created_at',
      ])
      .where('id', '=', artifactId)
      .where('audit_id', '=', audit.id)
      .where('task_id', '=', task.id)
      .executeTakeFirstOrThrow();
    if (artifact.answer_text !== result.answer_text)
      throw new Error('Prepared Commerce evidence mismatch');
    await recordPass(
      trx,
      ctx,
      {
        artifactId,
        answerText: artifact.answer_text,
        providerMetadata: artifact.provider_metadata,
        citations: artifact.citations,
        answerProducts: artifact.answer_products,
        capturedAt: artifact.created_at,
      },
      prepared,
    );
  };
}
