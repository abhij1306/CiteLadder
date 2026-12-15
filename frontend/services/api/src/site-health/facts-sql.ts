import { sql, type RawBuilder } from 'kysely';

export function readFactsOnce<T>(
  column: string,
  build: (facts: RawBuilder<unknown>) => RawBuilder<T>,
): RawBuilder<T> {
  const facts = sql.ref('detoasted.facts');
  return sql<T>`(select ${build(facts)}
    from (select '{}'::jsonb || ${sql.ref(column)} as facts offset 0) detoasted)`;
}
