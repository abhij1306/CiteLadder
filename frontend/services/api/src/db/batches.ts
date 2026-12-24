import type { DeleteQueryBuilder, DeleteResult, SelectQueryBuilder } from 'kysely';

import { cleanupPhaseMs } from '../config/execution.ts';
import type { DB } from '../generated/db-schema.ts';
import type { Database } from './database.ts';

type BatchedDelete<Picked extends keyof DB, Removed extends keyof DB> = {
  size: number;
  canAdmit?: () => boolean;
  lock?: (trx: Database) => Promise<unknown>;
  pick: (trx: Database) => SelectQueryBuilder<DB, Picked, { id: string }>;
  remove: (trx: Database, ids: string[]) => DeleteQueryBuilder<DB, Removed, DeleteResult>;
};

export async function deleteInBatches<Picked extends keyof DB, Removed extends keyof DB>(
  db: Database,
  { size, canAdmit = () => true, lock, pick, remove }: BatchedDelete<Picked, Removed>,
): Promise<number> {
  const deleteBatch = () =>
    db.transaction().execute(async (trx) => {
      await lock?.(trx);
      const rows = await pick(trx).limit(size).forUpdate().skipLocked().execute();
      if (!rows.length) return 0;
      const ids = rows.map((row) => row.id);
      return Number((await remove(trx, ids).executeTakeFirstOrThrow()).numDeletedRows);
    });
  const deadline = performance.now() + cleanupPhaseMs;
  let total = 0;
  while (canAdmit() && performance.now() < deadline) {
    const deleted = await deleteBatch(); // NOSONAR
    total += deleted;
    if (deleted < size) break;
  }
  return total;
}
