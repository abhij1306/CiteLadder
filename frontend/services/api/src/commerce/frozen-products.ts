import { createHash, randomUUID } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { z } from 'zod';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { chunksOf } from '../lists.ts';
import type { CommerceScope } from './reads.ts';

const referenceSchema = z.looseObject({ product_chunks: z.array(z.uuid()) });

export async function withFrozenProducts(
  db: Database,
  scope: CommerceScope,
  stored: unknown,
): Promise<unknown> {
  const reference = referenceSchema.safeParse(stored);
  if (!reference.success) return stored;
  const { product_chunks: chunks, ...facts } = reference.data;
  const products: unknown[] = [];
  for (const ids of chunksOf(chunks, policy.commerce.frozen_chunks_read)) {
    const rows = await db // NOSONAR
      .selectFrom('commerce_frozen_products')
      .select(['id', 'products'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('id', 'in', ids)
      .execute();
    const held = new Map(rows.map((row) => [row.id, row.products]));
    for (const id of ids) {
      const chunk = held.get(id);
      if (!Array.isArray(chunk)) throw new Error('A run names frozen products that are not stored');
      for (const product of chunk) products.push(product);
    }
  }
  return { ...facts, products };
}

type Chunk = Readonly<{ hash: string; packed: Buffer }>;

const endsChunk = (productId: string) =>
  Number.parseInt(productId.slice(-2), 16) < policy.commerce.frozen_chunk.boundary;

export class ChunkedProducts {
  readonly chunks: Chunk[] = [];
  private pending: string[] = [];
  private pendingBytes = 0;
  count = 0;

  add({ id, text }: Readonly<{ id: string; text: string }>) {
    this.count++;
    this.pending.push(text);
    this.pendingBytes += text.length;
    const { products_max: most, max_bytes: bytes } = policy.commerce.frozen_chunk;
    if (endsChunk(id) || this.pending.length >= most || this.pendingBytes >= bytes) this.close();
  }

  close() {
    if (!this.pending.length) return;
    const products = `[${this.pending.join(',')}]`;
    const hash = createHash('sha256').update(products).digest('hex');
    this.chunks.push({ hash, packed: deflateRawSync(products, { level: 1 }) });
    this.pending = [];
    this.pendingBytes = 0;
  }
}

async function storedIds(db: Database, scope: CommerceScope, chunks: readonly Chunk[]) {
  const rows = await db
    .selectFrom('commerce_frozen_products')
    .select(['id', 'content_hash'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where(
      'content_hash',
      'in',
      chunks.map((chunk) => chunk.hash),
    )
    .execute();
  return new Map(rows.map((row) => [row.content_hash, row.id]));
}

export async function storeProducts(
  db: Database,
  scope: CommerceScope,
  { chunks }: ChunkedProducts,
): Promise<string[]> {
  const ids: string[] = [];
  for (const batch of chunksOf(chunks, policy.commerce.frozen_chunk.write_rows)) {
    let held = await storedIds(db, scope, batch); // NOSONAR
    const missing = batch.filter((chunk) => !held.has(chunk.hash));
    if (missing.length) {
      await db // NOSONAR
        .insertInto('commerce_frozen_products')
        .values(
          missing.map((chunk) => ({
            id: randomUUID(),
            workspace_id: scope.workspaceId,
            project_id: scope.projectId,
            content_hash: chunk.hash,
            products: inflateRawSync(chunk.packed).toString(),
            created_at: new Date(),
          })),
        )
        .onConflict((conflict) => conflict.columns(['project_id', 'content_hash']).doNothing())
        .execute();
      held = await storedIds(db, scope, batch); // NOSONAR
    }
    for (const chunk of batch) {
      const id = held.get(chunk.hash);
      if (!id) throw new Error('A frozen chunk was not stored');
      ids.push(id);
    }
  }
  return ids;
}
