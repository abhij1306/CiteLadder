import {
  rankCompetitorPositionSchema,
  type RankRunCheck,
} from '@citeladder/contracts/rank-tracking';
import { sql, type Selectable } from 'kysely';
import { z } from 'zod';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import type { RankChecks } from '../generated/db-schema.ts';
import type { ProjectScope as Scope } from '../projects/brand-profile.ts';

export const competitorsSchema = z.array(rankCompetitorPositionSchema).catch([]);

export const CHECK_COLUMNS = [
  'id',
  'keyword_id',
  'outcome',
  'error_code',
  'position',
  'url',
  'aio_present',
  'aio_cited',
  'aio_cited_url',
  'parser_version',
  'competitor_positions',
  'checked_at',
] as const;

export type CheckRow = Pick<Selectable<RankChecks>, (typeof CHECK_COLUMNS)[number]>;

export const sourcesUnresolved = (row: Pick<CheckRow, 'parser_version'>) =>
  row.parser_version === policy.rank_tracking.unresolved_sources_version;

function aioOf(row: CheckRow) {
  if (row.aio_present !== true) return { kind: 'absent' } as const;
  if (row.aio_cited === true && row.aio_cited_url)
    return { kind: 'cited', url: row.aio_cited_url } as const;
  return { kind: sourcesUnresolved(row) ? 'unresolved' : 'not_cited' } as const;
}

export function checkView(row: CheckRow): RankRunCheck {
  const checked_at = row.checked_at.toISOString();
  if (row.outcome !== 'observed') return { kind: 'failed', checked_at, error_code: row.error_code };
  return {
    kind: 'observed',
    checked_at,
    position: row.position,
    url: row.url,
    aio: aioOf(row),
    competitors: competitorsSchema.parse(row.competitor_positions),
  };
}

export async function latestPairs(db: Database, scope: Scope, { observedOnly = false } = {}) {
  const rows = await db
    .selectFrom((eb) =>
      eb
        .selectFrom('rank_checks')
        .select(CHECK_COLUMNS)
        .select(
          sql<number>`row_number() over (partition by keyword_id order by checked_at desc, id desc)`.as(
            'recency',
          ),
        )
        .where('workspace_id', '=', scope.workspaceId)
        .where('project_id', '=', scope.projectId)
        .$if(observedOnly, (query) => query.where('outcome', '=', 'observed'))
        .as('ranked'),
    )
    .selectAll()
    .where('recency', '<=', 2)
    .orderBy('keyword_id')
    .orderBy('recency')
    .execute();
  return Map.groupBy(rows, (row) => row.keyword_id);
}
