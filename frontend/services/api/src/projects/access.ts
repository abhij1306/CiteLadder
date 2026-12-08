import type { Database } from '../db/database.ts';
import { WorkspaceScope } from '../db/workspace-scope.ts';
import { notFound } from '../errors.ts';

export async function requireProject(
  db: Database,
  scope: { workspaceId: string; projectId: string },
): Promise<void> {
  const project = await new WorkspaceScope(scope.workspaceId)
    .selectFrom(db, 'projects')
    .select('id')
    .where('id', '=', scope.projectId)
    .where('deletion_requested_at', 'is', null)
    .executeTakeFirst();
  if (project === undefined) throw notFound('Project');
}
