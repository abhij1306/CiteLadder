import { sql } from 'kysely';

import { policy } from '../config.ts';
import type { CommerceScope } from './reads.ts';

const NOTHING = sql``;

export function brandHits(scope: CommerceScope, category: string | null) {
  const ws = scope.workspaceId,
    project = scope.projectId;
  const mentions = category ? sql`AND false` : NOTHING;
  const readsBrands = category
    ? NOTHING
    : sql`WHERE sp.parser_version <> ALL(${policy.commerce.products.brand_blind_parsers}::text[])`;
  return sql`
    -- Without a category, a brand counts when it is named without a product too. Passes from before
    -- that was recorded cannot say a brand was absent, so no brand figure counts them.
    brand_passes AS (SELECT sp.* FROM scoped_passes sp ${readsBrands}),
    brand_executions AS (SELECT count(DISTINCT task_id)::int AS n FROM brand_passes),
    own AS (
      SELECT btrim(p.brand_name) AS brand, lower(btrim(p.brand_name)) AS brand_key
      FROM projects p WHERE p.workspace_id = ${ws} AND p.id = ${project}
    ),
    own_keys AS (
      SELECT brand_key FROM own WHERE brand_key <> ''
      UNION
      SELECT lower(btrim(a.alias)) FROM brand_aliases a
      JOIN brands b ON b.id = a.brand_id AND b.workspace_id = a.workspace_id
      WHERE b.workspace_id = ${ws} AND b.project_id = ${project}
    ),
    held AS (
      SELECT f.task_id, f.holder_id, f.best_rank, f.surface_kind, f.slot_key, f.brand,
             (f.kind = 'owned' OR lower(btrim(f.brand)) IN (SELECT brand_key FROM own_keys)) AS owned
      -- A full join reads the catalog once; a fresh run is estimated at one row, and any other
      -- join may then read it again for every slot.
      FROM (SELECT s.*, h.holder_id AS listed, h.kind, h.brand
            FROM slots s FULL JOIN holders h ON h.holder_id = s.holder_id OFFSET 0) f
      WHERE f.task_id IS NOT NULL AND f.listed IS NOT NULL
    ),
    mentioned AS (
      SELECT o.task_id, CASE WHEN o.order_observable THEN o.rank END AS best_rank, o.surface_kind,
             o.observed_brand AS brand,
             lower(btrim(o.observed_brand)) IN (SELECT brand_key FROM own_keys) AS owned
      FROM commerce_recommendation_observations o
      JOIN brand_passes sp ON sp.pass_id = o.pass_id
      WHERE o.workspace_id = ${ws} AND o.project_id = ${project}
        AND o.classification = 'brand_mention' ${mentions}
    ),
    brand_hits AS (
      SELECT x.task_id, x.best_rank, x.surface_kind, x.owned, btrim(x.brand) AS brand,
             CASE WHEN x.owned AND (SELECT brand_key FROM own) <> '' THEN (SELECT brand_key FROM own)
                  ELSE lower(btrim(x.brand)) END AS brand_key,
             x.product, x.slot_key
      FROM (SELECT task_id, best_rank, surface_kind, brand, owned, true AS product, slot_key
            FROM held
            UNION ALL
            SELECT task_id, best_rank, surface_kind, brand, owned, false, NULL FROM mentioned) x
    )`;
}
