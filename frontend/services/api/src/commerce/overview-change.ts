import type { CommerceComparisonStatus } from '@citeladder/contracts/commerce-suite';
import { sql } from 'kysely';
import { z } from 'zod';

import { frozenComparisonKey } from '../analysis/comparison.ts';
import { DAY_MS } from '../calendar-days.ts';
import type { Database } from '../db/database.ts';
import { holderRows, scopedSlots } from './products.ts';
import type { CommerceScope } from './reads.ts';

type Period = { windowDays: number; until: Date };

const identitySchema = z.array(
  z.object({
    configuration: z.unknown(),
    matcher_version: z.string(),
    parser_version: z.string(),
  }),
);

const previousSchema = z.object({
  executions: z.number().int(),
  holders: z.array(z.object({ holder_id: z.uuid(), appearances: z.number().int() })),
  brands: z.array(z.object({ brand_key: z.string(), appearances: z.number().int() })),
});

export type PreviousShelf = {
  executions: number;
  holders: ReadonlyMap<string, number>;
  brands: ReadonlyMap<string, number>;
};

export function previousPeriod(current: Period): Period {
  return {
    windowDays: current.windowDays,
    until: new Date(current.until.getTime() - current.windowDays * DAY_MS - 1),
  };
}

async function identities(db: Database, scope: CommerceScope, period: Period) {
  const slots = scopedSlots(scope, { ...period, engine: null, promptSet: null });
  const result = await sql<unknown>`
    WITH ${slots}
    SELECT DISTINCT a.configuration, mp.matcher_version, mp.parser_version
    FROM scoped_passes sp
    JOIN commerce_match_passes mp ON mp.id = sp.pass_id AND mp.workspace_id = ${scope.workspaceId}
    JOIN audits a ON a.id = mp.audit_id AND a.workspace_id = mp.workspace_id
  `.execute(db);
  const keys = new Set<string>();
  for (const row of identitySchema.parse(result.rows)) {
    const key = frozenComparisonKey(row.configuration);
    if (key === null) return null;
    keys.add(JSON.stringify([key, row.matcher_version, row.parser_version]));
  }
  return keys;
}

export async function comparisonStatus(
  db: Database,
  scope: CommerceScope,
  input: { current: Period; executions: number; previousExecutions: number },
): Promise<CommerceComparisonStatus> {
  if (!input.executions) return 'no_observations';
  if (!input.previousExecutions) return 'no_baseline';
  const now = await identities(db, scope, input.current);
  const before = await identities(db, scope, previousPeriod(input.current));
  if (!now || !before) return 'identity_unavailable';
  const same = now.size === before.size && [...now].every((key) => before.has(key));
  return same ? 'comparable' : 'changed_context';
}

export async function previousShelf(
  db: Database,
  scope: CommerceScope,
  input: { period: Period; category: string | null },
): Promise<PreviousShelf> {
  const slots = scopedSlots(scope, { ...input.period, engine: null, promptSet: null });
  const holders = holderRows(scope, { source: 'all', category: input.category });
  const result = await sql<unknown>`
    WITH ${slots},
    holders AS (${holders}),
    held AS (
      SELECT s.task_id, s.holder_id, lower(btrim(h.brand)) AS brand_key
      FROM slots s JOIN holders h ON h.holder_id = s.holder_id
    )
    SELECT e.n AS executions,
      (SELECT coalesce(json_agg(json_build_object('holder_id', x.holder_id,
                'appearances', x.n)), '[]'::json)
        FROM (SELECT holder_id, count(DISTINCT task_id)::int AS n FROM held GROUP BY 1) x)
        AS holders,
      (SELECT coalesce(json_agg(json_build_object('brand_key', x.brand_key,
                'appearances', x.n)), '[]'::json)
        FROM (SELECT brand_key, count(DISTINCT task_id)::int AS n FROM held
              WHERE brand_key <> '' GROUP BY 1) x)
        AS brands
    FROM executions e
  `.execute(db);
  const row = previousSchema.parse(result.rows[0]);
  return {
    executions: row.executions,
    holders: new Map(row.holders.map((holder) => [holder.holder_id, holder.appearances])),
    brands: new Map(row.brands.map((brand) => [brand.brand_key, brand.appearances])),
  };
}

export function visibilityChange(
  input: { appearances: number; executions: number; previous: number | undefined },
  shelf: PreviousShelf | null,
): number | null {
  if (!shelf?.executions || !input.executions) return null;
  return input.appearances / input.executions - (input.previous ?? 0) / shelf.executions;
}
