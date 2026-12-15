import { randomUUID } from 'node:crypto';
import { sql, type Selectable } from 'kysely';

import type { Database } from '../db/database.ts';
import type { CommerceCompetitorCandidates } from '../generated/db-schema.ts';
import { lockCatalog } from './catalog-store.ts';
import type { ShelfTargetRef } from './catalog-revisions.ts';
import type { CommerceScope } from './reads.ts';
import { boundedText } from './shelf-parsing.ts';
import { matchRecommendation } from './shelf-names.ts';

export type Candidate = Selectable<CommerceCompetitorCandidates>;

async function knownProduct(
  db: Database,
  { workspaceId, projectId }: CommerceScope,
  observed: { title: string; brand: string },
  url: string,
) {
  const known = await db
    .selectFrom('commerce_competitor_candidates')
    .select(['id', 'canonical_url', 'product_name', 'brand_name', 'target_kind', 'target_id'])
    .where('workspace_id', '=', workspaceId)
    .where('project_id', '=', projectId)
    .orderBy(sql`state = 'approved'`, 'desc')
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  const samePage = url ? known.find((row) => row.canonical_url === url) : undefined;
  if (samePage) return samePage;
  const brand = observed.brand.trim().toLowerCase();
  const sameBrand = known.filter(
    (row) => !brand || !row.brand_name.trim() || row.brand_name.trim().toLowerCase() === brand,
  );
  const named = matchRecommendation(`${observed.brand} ${observed.title}`, {
    products: [],
    approved_competitors: sameBrand.map((row) => ({ ...row, brand_name: '' })),
  }).competitor;
  return known.find((row) => row.id === named?.id) ?? null;
}

async function fillPageUrl(
  db: Database,
  {
    scope,
    target,
    known,
    page,
  }: {
    scope: CommerceScope;
    target: ShelfTargetRef | null;
    known: Pick<Candidate, 'id' | 'canonical_url' | 'target_kind' | 'target_id'> | null;
    page: { url: string; evidence: Record<string, unknown> };
  },
) {
  if (!known || known.canonical_url || !page.url) return;
  if (known.target_kind !== (target?.target_kind ?? null)) return;
  if (known.target_id !== (target?.target_id ?? null)) return;
  const { workspaceId, projectId } = scope;
  await db
    .updateTable('commerce_competitor_candidates')
    .set({
      canonical_url: page.url,
      evidence: sql`evidence || ${JSON.stringify({ page_url_evidence: page.evidence })}::jsonb`,
    })
    .where('workspace_id', '=', workspaceId)
    .where('project_id', '=', projectId)
    .where('id', '=', known.id)
    .where('canonical_url', '=', '')
    .execute();
  known.canonical_url = page.url;
}

export async function findOrCreateCandidate(
  db: Database,
  scope: CommerceScope,
  target: ShelfTargetRef | null,
  observed: { title: string; brand: string; evidence: Record<string, unknown> },
  observedUrl: string,
): Promise<Candidate> {
  const { workspaceId, projectId } = scope;
  const find = (url: string, named: { title: string; brand: string }) =>
    db
      .selectFrom('commerce_competitor_candidates')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where('project_id', '=', projectId)
      .where('target_kind', target ? '=' : 'is', target?.target_kind ?? null)
      .where('target_id', target ? '=' : 'is', target?.target_id ?? null)
      .where('canonical_url', '=', url)
      .$if(!url, (query) =>
        query
          .where(sql<string>`lower(product_name)`, '=', named.title.toLowerCase())
          .where(sql<string>`lower(brand_name)`, '=', named.brand.toLowerCase()),
      )
      .orderBy('created_at')
      .orderBy('id')
      .limit(1)
      .executeTakeFirst();
  if (observedUrl) {
    const existing = await find(observedUrl, observed);
    if (existing) return existing;
  }
  await lockCatalog(db, { workspaceId, projectId });
  const known = await knownProduct(db, scope, observed, observedUrl);
  await fillPageUrl(db, {
    scope,
    target,
    known,
    page: { url: observedUrl, evidence: observed.evidence },
  });
  const url = known?.canonical_url ?? observedUrl;
  const raced = await find(url, {
    title: known?.product_name ?? observed.title,
    brand: known?.brand_name || observed.brand,
  });
  if (raced) return raced;
  return db
    .insertInto('commerce_competitor_candidates')
    .values({
      id: randomUUID(),
      workspace_id: workspaceId,
      project_id: projectId,
      target_kind: target?.target_kind ?? null,
      target_id: target?.target_id ?? null,
      canonical_url: url,
      product_name: boundedText(known?.product_name ?? observed.title, 512),
      brand_name: boundedText(known?.brand_name || observed.brand, 255),
      state: 'pending',
      source_kind: 'ai_observed',
      evidence: JSON.stringify(observed.evidence),
      attempt_id: null,
      decision_at: null,
      created_at: new Date(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}
