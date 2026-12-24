import { sql } from 'kysely';

import { withKnownSources } from '../analysis/unresolved-sources.ts';
import type { Database } from '../db/database.ts';
import { AnalysisNotFoundError } from './selection.ts';

export type SegmentScope = { topicId?: string | null; persona?: string | null };

export const segmented = (scope: SegmentScope) => Boolean(scope.topicId || scope.persona);

export function segmentMatch(alias: string, scope: SegmentScope) {
  const topic = sql.ref(`${alias}.topic_id`);
  const persona = sql.ref(`${alias}.persona`);
  return sql<boolean>`${topic} is not distinct from ${scope.topicId || null} and ${persona} is not distinct from ${scope.persona || null}`;
}

export async function segmentBlock(
  db: Database,
  key: SegmentScope & { workspaceId: string; auditId: string },
) {
  const stored = await db
    .selectFrom('audit_segment_metrics as segment')
    .select(['segment.id', 'segment.audit_id', 'segment.visibility_score', 'segment.metrics'])
    .where('segment.workspace_id', '=', key.workspaceId)
    .where('segment.audit_id', '=', key.auditId)
    .where(segmentMatch('segment', key))
    .execute();
  const [block] = await withKnownSources(db, key, stored);
  if (block === undefined)
    throw new AnalysisNotFoundError(
      key.persona
        ? 'The run asked no prompt for this persona'
        : 'The run asked no prompt in this topic',
      'not_measured',
    );
  return block;
}

export async function topicSegments(
  db: Database,
  scope: { workspaceId: string; projectId: string; persona?: string | null },
  auditIds: readonly string[],
) {
  const blocks = await db
    .selectFrom('audit_segment_metrics')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('audit_id', 'in', [...auditIds])
    .where('topic_id', 'is not', null)
    .where('persona', 'is not distinct from', scope.persona || null)
    .select(['id', 'audit_id', 'topic_id', 'topic_name', 'metrics', 'visibility_score'])
    .$narrowType<{ topic_id: string; topic_name: string }>()
    .execute();
  return withKnownSources(db, scope, blocks);
}

export async function measuredPersonas(
  db: Database,
  scope: { workspaceId: string; projectId: string },
): Promise<string[]> {
  const rows = await db
    .selectFrom('audit_segment_metrics')
    .select('persona')
    .distinct()
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('persona', 'is not', null)
    .execute();
  return rows.flatMap((row) => (row.persona === null ? [] : [row.persona])).sort();
}
