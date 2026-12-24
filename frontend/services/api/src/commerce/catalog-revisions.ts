import { sql } from 'kysely';
import { z } from 'zod';

import type { Database } from '../db/database.ts';
import { enqueueDerivedOpportunityRefresh } from '../opportunities/enqueue.ts';
import { withFrozenProducts } from './frozen-products.ts';
import type { CommerceScope } from './reads.ts';
import {
  frozenTargetSchema,
  revisionIdentitySchema,
  type FrozenProduct,
  type FrozenShelfTarget,
} from './shelf-parsing.ts';
import { indexShelf } from './shelf-index.ts';

export type ShelfTargetRef = { target_kind: 'product' | 'category'; target_id: string };

type CatalogChange = { kind: 'import' | 'projection' | 'competitor_decision' | 'edit'; id: string };

export async function catalogChanged(
  db: Database,
  scope: CommerceScope,
  change: CatalogChange,
): Promise<void> {
  await enqueueDerivedOpportunityRefresh(db, {
    ...scope,
    triggerKind: `commerce_catalog_${change.kind}`,
    triggerId: change.id,
  });
}

type Shelf = { products: FrozenProduct[] };
class SharedShelves<Loaded extends Shelf> {
  private readonly loading = new Map<string, Promise<Loaded | null>>();
  private readonly loaded = new Map<string, WeakRef<Loaded>>();

  async get(key: string, read: () => Promise<Loaded | null>): Promise<Loaded | null> {
    const held = this.loaded.get(key)?.deref();
    if (held && !this.loading.has(key)) return held;
    const pending =
      this.loading.get(key) ?? this.share(key, read).finally(() => this.loading.delete(key));
    this.loading.set(key, pending);
    return pending;
  }

  private async share(key: string, read: () => Promise<Loaded | null>): Promise<Loaded | null> {
    const shelf = await read();
    if (!shelf) return null;
    for (const [stale, held] of this.loaded) if (!held.deref()) this.loaded.delete(stale);
    this.loaded.set(key, new WeakRef(shelf));
    await indexShelf(shelf.products);
    return shelf;
  }
}

const revisions = new SharedShelves<z.infer<typeof revisionIdentitySchema>>();
const targets = new SharedShelves<FrozenShelfTarget>();

export const matchingCatalog = (db: Database, scope: CommerceScope, id: string) =>
  revisions.get(`${scope.workspaceId}:${scope.projectId}:${id}`, () => readRevision(db, scope, id));

export const frozenTarget = (
  db: Database,
  audit: { workspaceId: string; auditId: string },
  target: ShelfTargetRef,
) =>
  targets.get(
    [audit.workspaceId, audit.auditId, target.target_kind, target.target_id].join(':'),
    () => readTarget(db, audit, target),
  );

async function readTarget(
  db: Database,
  { workspaceId, auditId }: { workspaceId: string; auditId: string },
  target: ShelfTargetRef,
) {
  const { rows } = await sql<{ project_id: string; target: unknown }>`
    SELECT a.project_id, frozen.target FROM audits a, jsonb_path_query(
      a.configuration, '$.commerce_measurement.targets[*] ? (@.kind == $kind && @.id == $id)',
      ${JSON.stringify({ kind: target.target_kind, id: target.target_id })}::jsonb
    ) WITH ORDINALITY AS frozen(target, position)
    WHERE a.workspace_id = ${workspaceId} AND a.id = ${auditId}
    ORDER BY frozen.position LIMIT 1`.execute(db);
  const [frozen] = rows;
  if (!frozen) return null;
  const scope = { workspaceId, projectId: frozen.project_id };
  const parsed = frozenTargetSchema.safeParse(await withFrozenProducts(db, scope, frozen.target));
  return parsed.success ? parsed.data : null;
}

async function readRevision(db: Database, scope: CommerceScope, id: string) {
  const row = await db
    .selectFrom('commerce_catalog_revisions')
    .select('identity_snapshot')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', id)
    .executeTakeFirst();
  if (!row) return null;
  return revisionIdentitySchema.parse(await withFrozenProducts(db, scope, row.identity_snapshot));
}
