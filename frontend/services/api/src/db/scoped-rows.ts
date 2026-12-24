import { sql, type RawBuilder } from 'kysely';
import type { Database } from './database.ts';

type Rows = { table: string; matches: RawBuilder<boolean> };

export async function deleteRows(db: Database, { table, matches }: Rows, limit?: number) {
  const name = sql.table(table);
  const statement =
    limit === undefined
      ? sql`delete from ${name} where ${matches}`
      : sql`delete from ${name} where id in (select id from ${name} where ${matches} limit ${limit})`;
  const result = await statement.execute(db);
  return Number(result.numAffectedRows ?? 0);
}

export async function tableBlocks(db: Database, table: string): Promise<number> {
  const relation = `public.${table}`;
  const { rows } = await sql<{ blocks: number }>`
    select ceil(pg_relation_size(to_regclass(${relation}))
      / current_setting('block_size')::numeric)::int as blocks`.execute(db);
  return rows[0]?.blocks ?? 0;
}

export async function rewriteBlocks(
  db: Database,
  { table, matches, column, value }: Rows & { column: string; value: RawBuilder<unknown> },
  { from, count }: { from: number; count: number },
) {
  const at = (block: number) => {
    const tid = `(${block},0)`;
    return sql`${tid}::tid`;
  };
  const result = await sql`update ${sql.table(table)} set ${sql.ref(column)} = ${value}
    where ctid >= ${at(from)} and ctid < ${at(from + count)} and ${matches}`.execute(db);
  return Number(result.numAffectedRows ?? 0);
}
