import { CompiledQuery, createQueryId, sql } from 'kysely';

import type { Database } from '../src/db/database.ts';

export function recordStatements(db: Database) {
  const statements: CompiledQuery[] = [];
  const recording = db.withPlugin({
    transformQuery: ({ node }) => {
      statements.push(db.getExecutor().compileQuery(node, createQueryId()));
      return node;
    },
    transformResult: ({ result }) => Promise.resolve(result),
  });
  return { recording, statements };
}

export async function scansWithNestedLoopsOnly(
  db: Database,
  read: (recording: Database) => Promise<unknown>,
  cte: string,
): Promise<number[]> {
  const { recording, statements } = recordStatements(db);
  await read(recording);
  return db.transaction().execute(async (trx) => {
    await sql`select set_config(name, 'off', true)
      from unnest(array['enable_hashjoin', 'enable_mergejoin', 'jit']) name`.execute(trx);
    const scans: number[] = [];
    for (const { sql: text, parameters } of statements) {
      if (!text.includes(cte)) continue;
      const explain = CompiledQuery.raw(`explain (analyze, format json) ${text}`, [...parameters]);
      const plan = JSON.stringify((await trx.executeQuery(explain)).rows); // NOSONAR
      const found = plan.matchAll(
        new RegExp(String.raw`"CTE Name":"${cte}".*?"Actual Loops":(\d+)`, 'gu'),
      );
      scans.push(...[...found].map(([, loops]) => Number(loops)));
    }
    return scans;
  });
}
