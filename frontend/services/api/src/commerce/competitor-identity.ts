import { randomUUID } from 'node:crypto';
import { sql, type Selectable } from 'kysely';

import type { Database } from '../db/database.ts';
import type { CommerceCompetitorCandidates } from '../generated/db-schema.ts';
import { lockCatalog } from './catalog-store.ts';
import type { ShelfTargetRef } from './catalog-revisions.ts';
import type { CommerceScope } from './reads.ts';
import { boundedText } from './shelf-parsing.ts';
import { FormIndex, inTurns, wordsOf } from './shelf-index.ts';
import { matchRecommendation, spokenWords } from './shelf-names.ts';

export type Candidate = Selectable<CommerceCompetitorCandidates>;

type KnownRow = Pick<
  Candidate,
  'id' | 'canonical_url' | 'product_name' | 'brand_name' | 'target_kind' | 'target_id'
>;

const brandKey = (brand: string) => brand.trim().toLowerCase();

export class KnownCandidates {
  private rows: KnownRow[] | null = null;
  private readonly pages = new Map<string, KnownRow>();
  private readonly spelled = new FormIndex<number>();

  private async load(db: Database, { workspaceId, projectId }: CommerceScope) {
    if (this.rows) return this.rows;
    const rows: KnownRow[] = await db
      .selectFrom('commerce_competitor_candidates')
      .select(['id', 'canonical_url', 'product_name', 'brand_name', 'target_kind', 'target_id'])
      .where('workspace_id', '=', workspaceId)
      .where('project_id', '=', projectId)
      .orderBy(sql`state = 'approved'`, 'desc')
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    let at = 0;
    await inTurns(() => {
      const row = rows[at];
      if (row) this.index(row, at++);
      return row !== undefined;
    });
    this.rows = rows;
    return rows;
  }

  private index(row: KnownRow, at: number) {
    this.indexPage(row, at);
    this.spelled.add(wordsOf(row.product_name), at);
  }

  private indexPage(row: KnownRow, at: number) {
    if (!row.canonical_url) return;
    if (!this.pages.has(row.canonical_url)) this.pages.set(row.canonical_url, row);
    this.spelled.add(wordsOf(row.canonical_url), at);
  }

  async find(
    db: Database,
    scope: CommerceScope,
    { title, brand, url }: { title: string; brand: string; url: string },
  ): Promise<KnownRow | null> {
    const rows = await this.load(db, scope);
    const samePage = url ? this.pages.get(url) : undefined;
    if (samePage) return samePage;
    const own = brandKey(brand);
    const text = `${brand} ${title}`;
    const possible = [...this.spelled.within(spokenWords(text))]
      .sort((a, b) => a - b)
      .flatMap((at) => rows[at] ?? [])
      .filter((row) => !own || !row.brand_name.trim() || brandKey(row.brand_name) === own);
    const named = matchRecommendation(text, {
      products: [],
      approved_competitors: possible.map((row) => ({ ...row, brand_name: '' })),
    }).competitor;
    return possible.find((row) => row.id === named?.id) ?? null;
  }

  filled(row: KnownRow, url: string) {
    row.canonical_url = url;
    const at = this.rows?.indexOf(row) ?? -1;
    if (at >= 0) this.indexPage(row, at);
  }

  created({ id, canonical_url, product_name, brand_name, target_kind, target_id }: Candidate) {
    if (!this.rows) return;
    const row = { id, canonical_url, product_name, brand_name, target_kind, target_id };
    this.index(row, this.rows.push(row) - 1);
  }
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
    known: KnownRow | null;
    page: { url: string; evidence: Record<string, unknown> };
  },
) {
  if (!known || known.canonical_url || !page.url) return false;
  if (known.target_kind !== (target?.target_kind ?? null)) return false;
  if (known.target_id !== (target?.target_id ?? null)) return false;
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
  return true;
}

async function knownWithPage(
  db: Database,
  candidates: KnownCandidates,
  {
    scope,
    target,
    observed,
    observedUrl,
  }: {
    scope: CommerceScope;
    target: ShelfTargetRef | null;
    observed: { title: string; brand: string; evidence: Record<string, unknown> };
    observedUrl: string;
  },
) {
  const known = await candidates.find(db, scope, { ...observed, url: observedUrl });
  const page = { url: observedUrl, evidence: observed.evidence };
  const filled = await fillPageUrl(db, { scope, target, known, page });
  if (known && filled) candidates.filled(known, observedUrl);
  return known;
}

export async function findOrCreateCandidate(
  db: Database,
  scope: CommerceScope & { candidates?: KnownCandidates },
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
  const candidates = scope.candidates ?? new KnownCandidates();
  const known = await knownWithPage(db, candidates, { scope, target, observed, observedUrl });
  const url = known?.canonical_url ?? observedUrl;
  const raced = await find(url, {
    title: known?.product_name ?? observed.title,
    brand: known?.brand_name || observed.brand,
  });
  if (raced) return raced;
  const created = await db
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
  candidates.created(created);
  return created;
}
