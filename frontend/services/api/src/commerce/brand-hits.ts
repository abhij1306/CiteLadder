import { sql } from 'kysely';

import type { CommerceScope } from './reads.ts';

const NOTHING = sql``;

export function brandHits(scope: CommerceScope, category: string | null) {
  const ws = scope.workspaceId,
    project = scope.projectId;
  const mentions = category ? sql`AND false` : NOTHING;
  return sql`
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
      SELECT s.task_id, s.holder_id, s.best_rank, s.surface_kind, s.slot_key, h.brand,
             (h.kind = 'owned' OR lower(btrim(h.brand)) IN (SELECT brand_key FROM own_keys)) AS owned
      FROM slots s JOIN holders h ON h.holder_id = s.holder_id
    ),
    mentioned AS (
      SELECT o.task_id, CASE WHEN o.order_observable THEN o.rank END AS best_rank, o.surface_kind,
             o.observed_brand AS brand,
             lower(btrim(o.observed_brand)) IN (SELECT brand_key FROM own_keys) AS owned
      FROM commerce_recommendation_observations o
      JOIN scoped_passes sp ON sp.pass_id = o.pass_id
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
