import { randomUUID } from 'node:crypto';
import type { Insertable } from 'kysely';
import type { Database } from '../db/database.ts';
import type { CommerceRecommendationObservations } from '../generated/db-schema.ts';
import type { ShoppingResult } from '../search-surfaces/scraper-parsing.ts';
import { chunksOf } from '../lists.ts';
import {
  findOrCreateCandidate,
  type Candidate,
  type KnownCandidates,
} from './competitor-identity.ts';
import type { ShelfTargetRef } from './catalog-revisions.ts';
import { storedPrice, storeName } from './card-facts.ts';
import {
  boundedText,
  competitorPageUrl,
  NO_MATCH,
  nonSellerHost,
  shelfPolicy,
  type ShelfCatalog,
  type ShelfMatch,
} from './shelf-parsing.ts';
import {
  creditedHolders,
  matchPageUrl,
  matchRecommendation,
  type BrandRules,
} from './shelf-names.ts';

export type SlotFields = Omit<
  Insertable<CommerceRecommendationObservations>,
  | 'id'
  | 'workspace_id'
  | 'project_id'
  | 'audit_id'
  | 'task_id'
  | 'artifact_id'
  | 'pass_id'
  | 'target_kind'
  | 'target_id'
  | 'parser_version'
  | 'matcher_version'
  | 'created_at'
>;
export type Versions = { parser: string; matcher: string; resolver: string };
export type PassContext = {
  workspaceId: string;
  projectId: string;
  auditId: string;
  taskId: string;
  target: ShelfTargetRef | null;
  catalog: ShelfCatalog;
  revisionId: string | null;
  versions: Versions;
  owned: string[];
  locale: string;
  brands: BrandRules;
  ownBrands: string[];
};
export type Pass = PassContext & { passId: string; candidates: KnownCandidates };
export type StoredAnswer = {
  artifactId: string;
  answerText: string;
  providerMetadata: unknown;
  citations: unknown;
  answerProducts: unknown;
  capturedAt: Date;
};

function observationClassification(matched: ShelfMatch, candidate: { state: string } | null) {
  if (matched.product) return 'owned';
  if (matched.competitor) return 'approved_competitor';
  if (!candidate) return 'unresolved';
  if (candidate.state === 'approved') return 'approved_competitor';
  return candidate.state === 'rejected' ? 'rejected_competitor' : 'ai_observed_competitor';
}
export function holderFields(
  matched: ShelfMatch,
  candidate: Candidate | null,
  observed: { title: string; brand: string; mention?: string },
) {
  if (observed.mention)
    return {
      product_id: null,
      competitor_candidate_id: null,
      classification: 'brand_mention',
      observed_product: '',
      observed_brand: boundedText(observed.mention, 255),
      match_confidence: 1,
    };
  return {
    product_id: matched.product?.id ?? null,
    competitor_candidate_id: matched.competitor?.id ?? candidate?.id ?? null,
    classification: observationClassification(matched, candidate),
    observed_product: boundedText(
      matched.product?.name ??
        matched.competitor?.product_name ??
        candidate?.product_name ??
        observed.title,
      512,
    ),
    observed_brand: boundedText(
      matched.product?.brand ??
        matched.competitor?.brand_name ??
        candidate?.brand_name ??
        observed.brand,
      255,
    ),
    match_confidence: matched.confidence,
  };
}
export async function insertObservations(
  db: Database,
  pass: Pass,
  { artifactId, slots }: { artifactId: string; slots: readonly SlotFields[] },
): Promise<string[]> {
  const rows = slots.map((slot) => ({
    id: randomUUID(),
    workspace_id: pass.workspaceId,
    project_id: pass.projectId,
    audit_id: pass.auditId,
    task_id: pass.taskId,
    artifact_id: artifactId,
    pass_id: pass.passId,
    target_kind: pass.target?.target_kind ?? null,
    target_id: pass.target?.target_id ?? null,
    parser_version: pass.versions.parser,
    matcher_version: pass.versions.matcher,
    created_at: new Date(),
    ...slot,
  }));
  for (const batch of chunksOf(rows, shelfPolicy.write_rows))
    await db.insertInto('commerce_recommendation_observations').values(batch).execute(); // NOSONAR
  return rows.map((row) => row.id);
}
type CardHolder = { matched: ShelfMatch; candidate: Candidate | null };
async function rememberedHolder(
  db: Database,
  { workspaceId, projectId, target, catalog }: PassContext,
  { externalProductId, capturedAt }: { externalProductId: string; capturedAt: Date },
): Promise<CardHolder | null> {
  const earlier = await db
    .selectFrom('commerce_recommendation_observations')
    .select(['pass_id', 'product_id', 'competitor_candidate_id'])
    .where('workspace_id', '=', workspaceId)
    .where('project_id', '=', projectId)
    .where('observed_external_product_id', '=', externalProductId)
    .where('created_at', '<', capturedAt)
    .where((eb) =>
      eb.or([eb('product_id', 'is not', null), eb('competitor_candidate_id', 'is not', null)]),
    )
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (!earlier) return null;
  const product = catalog.products.find((row) => row.id === earlier.product_id);
  if (product) {
    const credited = await db
      .selectFrom('commerce_recommendation_observations')
      .select('product_id')
      .where('workspace_id', '=', workspaceId)
      .where('pass_id', '=', earlier.pass_id)
      .where('observed_external_product_id', '=', externalProductId)
      .execute();
    const creditedIds = new Set(credited.map((seen) => seen.product_id));
    const twins = catalog.products.filter(
      (row) => row.id !== product.id && creditedIds.has(row.id),
    );
    return { matched: { product, competitor: null, confidence: 1, twins }, candidate: null };
  }
  const competitor = catalog.approved_competitors.find(
    (row) => row.id === earlier.competitor_candidate_id,
  );
  if (competitor) return { matched: { product: null, competitor, confidence: 1 }, candidate: null };
  if (!earlier.competitor_candidate_id || !target) return null;
  const candidate = await db
    .selectFrom('commerce_competitor_candidates')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('project_id', '=', projectId)
    .where('target_kind', '=', target.target_kind)
    .where('target_id', '=', target.target_id)
    .where('id', '=', earlier.competitor_candidate_id)
    .executeTakeFirst();
  return candidate ? { matched: NO_MATCH, candidate } : null;
}
const candidatePage = (card: ShoppingResult, owned: string[], nameOnly: boolean) => {
  if (card.url) return competitorPageUrl(card.url, owned);
  return nameOnly ? '' : null;
};

async function cardHolder(
  db: Database,
  ctx: Pass,
  { card, capturedAt, nameOnly }: { card: ShoppingResult; capturedAt: Date; nameOnly: boolean },
): Promise<CardHolder> {
  const byUrl = card.url ? matchPageUrl(card.url, ctx.catalog) : NO_MATCH;
  if (byUrl.product || byUrl.competitor) return { matched: byUrl, candidate: null };
  const remembered = card.external_product_id
    ? await rememberedHolder(db, ctx, { externalProductId: card.external_product_id, capturedAt })
    : null;
  if (remembered) return remembered;
  const byName = matchRecommendation(card.title, ctx.catalog, ctx.brands);
  if (byName.product || byName.competitor) return { matched: byName, candidate: null };
  const url = candidatePage(card, ctx.owned, nameOnly);
  if (url === null || !ctx.target) return { matched: NO_MATCH, candidate: null };
  const candidate = await findOrCreateCandidate(
    db,
    ctx,
    ctx.target,
    {
      title: card.title,
      brand: '',
      evidence: {
        surface_kind: 'shopping_result',
        observation_text: boundedText(card.title, shelfPolicy.span_chars),
        card_product_url: card.url,
        merchant_name: card.merchant_name,
        external_product_id: card.external_product_id,
      },
    },
    url,
  );
  return { matched: NO_MATCH, candidate };
}
function cardMerchant({ url, domain }: ShoppingResult) {
  const host = URL.canParse(url) ? new URL(url).hostname : domain;
  return host && nonSellerHost(host)
    ? { merchant_url: '', merchant_domain: '' }
    : { merchant_url: url, merchant_domain: boundedText(domain, 512) };
}
export async function recordCard(
  db: Database,
  pass: Pass,
  { card, answer, nameOnly }: { card: ShoppingResult; answer: StoredAnswer; nameOnly: boolean },
) {
  const { matched, candidate } = await cardHolder(db, pass, {
    card,
    capturedAt: answer.capturedAt,
    nameOnly,
  });
  const bounded = (value: string | null) => (value === null ? null : boundedText(value, 255));
  await insertObservations(db, pass, {
    artifactId: answer.artifactId,
    slots: creditedHolders(matched).map((holder) => ({
      ...holderFields(holder, candidate, { title: card.title, brand: '' }),
      observed_title: boundedText(card.title, 512),
      observed_price: storedPrice(card.price),
      observed_currency: card.currency,
      ...cardMerchant(card),
      observed_tag: bounded(card.tag),
      observed_merchant_name: bounded(storeName(card.merchant_name) || null),
      observed_rating: card.rating === null ? null : String(card.rating),
      observed_review_count: card.rating === null ? null : card.reviews,
      observed_external_product_id: bounded(card.external_product_id),
      observed_image_url: card.image_url,
      model_version: '',
      resolver_outcome: 'not_needed',
      resolver_template_version: null,
      rank: card.position,
      order_observable: true,
      surface_kind: 'shopping_result',
    })),
  });
}
