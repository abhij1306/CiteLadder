import { policy } from '../config.ts';
import { keepAttemptCosts } from '../audits/costs.ts';
import type { Database } from '../db/database.ts';
import { notFound } from '../errors.ts';
import { getLogger } from '../logging.ts';
import { acquireProjectLock } from '../prompts/locks.ts';
import type { ProjectScope } from './brand-profile.ts';
import { deleteProjectRows, lockProjectRow, markProjectDeleted, removeProject } from './service.ts';

const logger = getLogger('app.projects');
const settings = policy.projects.deletion;

export async function requestProjectDeletion(trx: Database, scope: ProjectScope, at: Date) {
  await acquireProjectLock(trx, scope.projectId);
  if (!(await lockProjectRow(trx, scope))) return false;
  await markProjectDeleted(trx, scope, at);
  return true;
}

export async function deleteProject(db: Database, scope: ProjectScope, at = new Date()) {
  await db.transaction().execute(async (trx) => {
    await acquireProjectLock(trx, scope.projectId);
    if (!(await lockProjectRow(trx, scope))) throw notFound('Project');
    await markProjectDeleted(trx, scope, at);
  });
}

async function drainProjectRows(db: Database, scope: ProjectScope, canAdmit: () => boolean) {
  for (const table of settings.batched_tables) {
    let removed = settings.batch_rows;
    while (removed === settings.batch_rows) {
      if (!canAdmit()) return false;
      removed = await deleteProjectRows(db, scope, { table, limit: settings.batch_rows }); // NOSONAR
    }
  }
  return true;
}

export async function finishProjectDeletion(
  db: Database,
  scope: ProjectScope,
  canAdmit: () => boolean = () => true,
) {
  if (!(await drainProjectRows(db, scope, canAdmit))) return 'paused';
  return (await removeRequestedProject(db, scope)) ? 'removed' : 'waiting';
}

function removeRequestedProject(db: Database, scope: ProjectScope) {
  return db.transaction().execute(async (trx) => {
    await acquireProjectLock(trx, scope.projectId);
    if (!(await lockProjectRow(trx, scope, 'requested'))) return false;
    await keepAttemptCosts(trx, scope);
    await removeProject(trx, scope);
    return true;
  });
}

export async function purgeDeletedProjects(
  db: Database,
  tickAdmits: () => boolean = () => true,
  now: () => number = () => performance.now(),
): Promise<number> {
  if (!tickAdmits()) return 0;
  const until = now() + settings.tick_ms;
  const canAdmit = () => tickAdmits() && now() < until;
  const requested = await db
    .selectFrom('projects')
    .select(['id', 'workspace_id'])
    .where('deletion_requested_at', 'is not', null)
    .orderBy('deletion_requested_at')
    .orderBy('id')
    .limit(settings.projects_per_tick)
    .execute();
  let removed = 0;
  for (const { id: projectId, workspace_id: workspaceId } of requested) {
    const scope = { workspaceId, projectId };
    const outcome = await finishProjectDeletion(db, scope, canAdmit); // NOSONAR
    if (outcome === 'paused') break;
    if (outcome !== 'removed') continue;
    removed += 1;
    logger.info('project.deleted', { workspace_id: workspaceId, project_id: projectId });
  }
  return removed;
}
