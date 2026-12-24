import { robotsFactsSchema } from '@citeladder/contracts/site-health';
import { sql } from 'kysely';
import { policy } from '../../config.ts';
import type { Database } from '../../db/database.ts';
import { wireUtc, utcTextOf } from '../../db/timestamps.ts';
import { WorkspaceScope } from '../../db/workspace-scope.ts';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
  InvalidCursorError,
} from '../../http/keyset-cursor.ts';
import { parseUuid } from '../../http/uuid.ts';

const CONTROL_CHARACTERS = String.raw`[\u0001-\u0008\u000B\u000C\u000E-\u001F]`;

function sharedLimit(lengths: readonly number[], total: number) {
  let left = total;
  const shortestFirst = lengths.toSorted((a, b) => a - b);
  for (const [index, length] of shortestFirst.entries()) {
    const share = Math.floor(left / (shortestFirst.length - index));
    if (length > share) return share;
    left -= length;
  }
  return total;
}

async function snapshotsOf(
  db: Database,
  scope: { workspaceId: string; projectId: string },
  ids: string[],
) {
  if (!ids.length) return [];
  const chosen = () =>
    new WorkspaceScope(scope.workspaceId)
      .selectFrom(db, 'robots_snapshots')
      .where('project_id', '=', scope.projectId)
      .where('id', 'in', ids);
  const lengths = await chosen()
    .select(sql<number>`length(body)`.as('length'))
    .execute();
  const limit = sharedLimit(
    lengths.map((row) => row.length),
    policy.site_health.reads.robots_history_body_chars,
  );
  return chosen()
    .select(['id', 'origin', 'content_hash', 'status_code'])
    .select([
      sql<string>`regexp_replace(left(body, ${limit}), ${CONTROL_CHARACTERS}, ${'\ufffd'}, 'g')`.as(
        'body',
      ),
      sql<boolean>`truncated or length(body) > ${limit}`.as('truncated'),
    ])
    .execute();
}

export async function robotsHistory(
  db: Database,
  workspaceId: string,
  projectId: string,
  input: { limit: number; cursor: string | null },
) {
  const workspace = new WorkspaceScope(workspaceId);
  const filters = { workspace_id: workspaceId, project_id: projectId };
  let query = workspace
    .selectFrom(db, 'site_crawls')
    .select(['id', 'robots_snapshot_id'])
    .select(sql<unknown>`site_facts -> 'robots'`.as('robots'))
    .select(utcTextOf(sql.ref('robots_observed_at')).as('observed_at'))
    .where('project_id', '=', projectId)
    .where('robots_observed_at', 'is not', null);
  if (input.cursor) {
    const keys = decodeKeysetCursor(input.cursor, 'robots-history', filters);
    const id = parseUuid(keys[1]);
    if (keys.length !== 2 || !keys[0] || !Number.isFinite(Date.parse(keys[0])) || !id)
      throw new InvalidCursorError('invalid cursor');
    query = query.where(
      sql<boolean>`(robots_observed_at, id) < (${keys[0]}::timestamptz, ${id}::uuid)`,
    );
  }
  const rows = await query
    .orderBy('robots_observed_at', 'desc')
    .orderBy('id', 'desc')
    .limit(input.limit + 1)
    .execute();
  const page = rows.slice(0, input.limit);
  const ids = [
    ...new Set(page.flatMap((row) => (row.robots_snapshot_id ? [row.robots_snapshot_id] : []))),
  ];
  const snapshots = await snapshotsOf(db, { workspaceId, projectId }, ids);
  const last = page.at(-1);
  return {
    items: page.map((row) => ({
      crawl_id: row.id,
      robots: robotsFactsSchema.parse(row.robots),
    })),
    snapshots,
    next_cursor:
      rows.length > input.limit && last
        ? encodeKeysetCursor('robots-history', filters, [wireUtc(last.observed_at), last.id])
        : null,
  };
}
