import { setImmediate as nextTurn } from 'node:timers/promises';
import { sql, type RawBuilder } from 'kysely';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';

export function readFactsOnce<T>(
  column: string,
  build: (facts: RawBuilder<unknown>) => RawBuilder<T>,
): RawBuilder<T> {
  const facts = sql.ref('detoasted.facts');
  return sql<T>`(select ${build(facts)}
    from (select '{}'::jsonb || ${sql.ref(column)} as facts offset 0) detoasted)`;
}

type FactsRead<Row> = {
  workspaceId: string;
  rows: readonly Row[];
  build: (facts: RawBuilder<unknown>) => RawBuilder<unknown>;
};

export async function* rowsWithFacts<Row extends { artifact_id: string | null }>(
  db: Database,
  { workspaceId, rows, build }: FactsRead<Row>,
): AsyncGenerator<{ row: Row; facts: unknown }> {
  const size = policy.site_health.crawl.facts_batch_pages;
  for (let offset = 0; offset < rows.length; offset += size) {
    const batch = rows.slice(offset, offset + size);
    const ids = batch.flatMap((row) => row.artifact_id ?? []);
    const read = await db // NOSONAR
      .selectFrom('site_fetch_artifacts')
      .select(['id', readFactsOnce('normalized_facts', build).as('facts')])
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', sql<string>`any(${ids}::uuid[])`)
      .execute();
    const byId = new Map(read.map((artifact) => [artifact.id, artifact.facts]));
    for (const row of batch) {
      yield { row, facts: (row.artifact_id === null ? null : byId.get(row.artifact_id)) ?? null };
      await nextTurn(); // NOSONAR
    }
  }
}

export const anchorListsSql = (facts: RawBuilder<unknown>) => sql`jsonb_build_object(
  'anchors', ${facts} -> 'links' -> 'anchors',
  'unrendered_anchors', ${facts} -> 'links' -> 'unrendered_anchors')`;
