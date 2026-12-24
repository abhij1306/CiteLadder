import type { CommerceComparisonStatus } from '@citeladder/contracts/commerce-suite';
import { sql } from 'kysely';
import { z } from 'zod';

import { frozenComparisonKey } from '../analysis/comparison.ts';
import { DAY_MS } from '../calendar-days.ts';
import type { Database } from '../db/database.ts';
import { brandHits } from './brand-hits.ts';
import { holderRows, scopedSlots } from './products.ts';
import type { CommerceScope } from './reads.ts';
import { shelfPolicy } from './shelf-parsing.ts';
import { frozenSettings } from '../audits/audit-row.ts';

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
  brand_executions: z.number().int(),
  holders: z.array(z.object({ holder_id: z.uuid(), appearances: z.number().int() })),
  brands: z.array(z.object({ brand_key: z.string(), appearances: z.number().int() })),
});

export type PreviousShelf = {
  executions: number;
  brandExecutions: number;
  holders: ReadonlyMap<string, number>;
  brands: ReadonlyMap<string, number>;
};

export function previousPeriod(current: Period): Period {
  return {
    windowDays: current.windowDays,
    until: new Date(current.until.getTime() - current.windowDays * DAY_MS - 1),
  };
}

async function creditedToTheCap(db: Database, scope: CommerceScope, period: Period) {
  const slots = scopedSlots(scope, { ...period, engine: null, promptSet: null });
  const { rows } = await sql<{ capped: boolean }>`
    WITH ${slots}
    SELECT EXISTS (
      SELECT FROM commerce_recommendation_observations o
      WHERE o.pass_id = ANY(ARRAY(SELECT pass_id FROM scoped_passes))
        AND o.workspace_id = ${scope.workspaceId} AND o.project_id = ${scope.projectId}
        AND o.product_id IS NOT NULL
      GROUP BY o.pass_id, o.surface_kind, o.rank
      HAVING count(DISTINCT o.product_id) >= ${shelfPolicy.credited_products_max}
    ) AS capped`.execute(db);
  return rows[0]?.capped === true;
}

async function identities(db: Database, scope: CommerceScope, period: Period) {
  const slots = scopedSlots(scope, { ...period, engine: null, promptSet: null });
  const result = await sql<unknown>`
    WITH ${slots}
    SELECT DISTINCT ${frozenSettings('a.configuration')}, mp.matcher_version, mp.parser_version
    FROM (
      SELECT DISTINCT p.audit_id, p.workspace_id, p.matcher_version, p.parser_version
      FROM scoped_passes sp
      JOIN commerce_match_passes p ON p.id = sp.pass_id AND p.workspace_id = ${scope.workspaceId}
    ) mp
    JOIN audits a ON a.id = mp.audit_id AND a.workspace_id = mp.workspace_id
  `.execute(db);
  const { version: uncapped, same_below_cap_as: capped } = shelfPolicy.uncapped_matcher;
  const keys = new Set<string>();
  let anyUncapped = false;
  for (const row of identitySchema.parse(result.rows)) {
    const key = frozenComparisonKey(row.configuration);
    if (key === null) return null;
    const matcher = row.matcher_version === uncapped ? capped : row.matcher_version;
    anyUncapped ||= row.matcher_version === uncapped;
    keys.add(JSON.stringify([key, matcher, row.parser_version]));
  }
  return { keys, uncapped: anyUncapped };
}

export async function comparisonStatus(
  db: Database,
  scope: CommerceScope,
  input: { current: Period; executions: number; previousExecutions: number },
): Promise<CommerceComparisonStatus> {
  if (!input.executions) return 'no_observations';
  if (!input.previousExecutions) return 'no_baseline';
  const now = await identities(db, scope, input.current);
  const previous = previousPeriod(input.current);
  const before = await identities(db, scope, previous);
  if (!now || !before) return 'identity_unavailable';
  const same =
    now.keys.size === before.keys.size && [...now.keys].every((key) => before.keys.has(key));
  if (!same) return 'changed_context';
  const mayDiffer =
    (now.uncapped || before.uncapped) &&
    ((await creditedToTheCap(db, scope, input.current)) ||
      (await creditedToTheCap(db, scope, previous)));
  return mayDiffer ? 'changed_context' : 'comparable';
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
    ${brandHits(scope, input.category)}
    SELECT e.n AS executions, (SELECT n FROM brand_executions) AS brand_executions,
      (SELECT coalesce(json_agg(json_build_object('holder_id', x.holder_id,
                'appearances', x.n)), '[]'::json)
        FROM (SELECT holder_id, count(DISTINCT task_id)::int AS n FROM held GROUP BY 1) x)
        AS holders,
      (SELECT coalesce(json_agg(json_build_object('brand_key', x.brand_key,
                'appearances', x.n)), '[]'::json)
        FROM (SELECT brand_key, count(DISTINCT task_id)::int AS n FROM brand_hits
              WHERE brand_key <> '' AND task_id IN (SELECT task_id FROM brand_passes)
              GROUP BY 1) x)
        AS brands
    FROM executions e
  `.execute(db);
  const row = previousSchema.parse(result.rows[0]);
  return {
    executions: row.executions,
    brandExecutions: row.brand_executions,
    holders: new Map(row.holders.map((holder) => [holder.holder_id, holder.appearances])),
    brands: new Map(row.brands.map((brand) => [brand.brand_key, brand.appearances])),
  };
}

export function visibilityChange(
  input: { appearances: number; executions: number; previous: number | undefined },
  shelf: Pick<PreviousShelf, 'executions'> | null,
): number | null {
  if (!shelf?.executions || !input.executions) return null;
  return input.appearances / input.executions - (input.previous ?? 0) / shelf.executions;
}
