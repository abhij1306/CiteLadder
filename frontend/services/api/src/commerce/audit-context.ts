import type { Database } from '../db/database.ts';
import { inTransaction } from '../db/database.ts';
import { ApiError, notFound } from '../errors.ts';
import { auditPolicy } from '../audits/config.ts';
import { freezeCatalog, FrozenShelves, type ShelfTarget } from './catalog-freeze.ts';
import type { CommerceScope } from './reads.ts';

const unavailable = (message: string) => new ApiError(400, message);

async function archivedProducts(
  db: Database,
  scope: CommerceScope,
  targets: readonly { target_kind: string; target_id: string }[],
) {
  const ids = targets.filter((row) => row.target_kind === 'product').map((row) => row.target_id);
  if (!ids.length) return new Set<string>();
  const rows = await db
    .selectFrom('commerce_products')
    .select('id')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', 'in', ids)
    .where('lifecycle_state', '=', 'archived')
    .execute();
  return new Set(rows.map((row) => row.id));
}

async function approvedTargets(db: Database, scope: CommerceScope, promptIds: readonly string[]) {
  const project = await db
    .selectFrom('projects')
    .select('id')
    .where('workspace_id', '=', scope.workspaceId)
    .where('id', '=', scope.projectId)
    .executeTakeFirst();
  if (!project) throw notFound('Project');
  if (!promptIds.length) return [];
  const approved = await db
    .selectFrom('commerce_prompt_targets')
    .selectAll()
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('prompt_id', 'in', promptIds)
    .where('approved_at', 'is not', null)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  const archived = await archivedProducts(db, scope, approved);
  return approved.filter((target) => !archived.has(target.target_id));
}

type ApprovedTarget = Awaited<ReturnType<typeof approvedTargets>>[number];

async function shelvesOf(
  db: Database,
  scope: CommerceScope,
  { targets, ...options }: Readonly<{ targets: readonly ApprovedTarget[]; refuses: boolean }>,
) {
  const ids = targets.flatMap((row) => (row.target_kind === 'category' ? [row.target_id] : []));
  const rows = ids.length
    ? await db
        .selectFrom('commerce_categories')
        .select(['id', 'name'])
        .where('workspace_id', '=', scope.workspaceId)
        .where('project_id', '=', scope.projectId)
        .where('id', 'in', ids)
        .execute()
    : [];
  const categories = new Map(rows.map((row) => [row.id, row]));
  const shelves = targets.flatMap(({ target_kind: kind, target_id: id }): ShelfTarget[] => {
    if (kind === 'product') return [{ kind, id, category: null }];
    if (kind !== 'category') throw unavailable('Selected Commerce target kind is unsupported');
    const category = categories.get(id);
    if (category) return [{ kind, id, category }];
    if (options.refuses) throw unavailable('Selected Commerce category is unavailable');
    return [];
  });
  return new FrozenShelves(shelves, options);
}

export type FrozenCommerce = {
  settings: { commerce_catalog?: Record<string, unknown>; catalog_left_out?: 'too_large' };
  measurement: string | null;
};

export const freezeCommerce = (
  db: Database,
  scope: CommerceScope,
  { measured, promptIds }: Readonly<{ measured: boolean; promptIds: readonly string[] }>,
): Promise<FrozenCommerce> =>
  inTransaction(db, async (trx) => {
    const targets = await approvedTargets(trx, scope, promptIds);
    const shelves = await shelvesOf(trx, scope, { targets, refuses: measured });
    const catalog = await freezeCatalog(trx, scope, { shelves, refuses: measured });
    if (catalog === 'too_large')
      return { settings: { catalog_left_out: catalog }, measurement: null };
    const revision = catalog;
    const settings = revision
      ? {
          commerce_catalog: {
            revision_id: revision.id,
            revision_number: revision.revision_number,
            parser_version: auditPolicy.commerce_versions.parser_version,
            matcher_version: auditPolicy.commerce_versions.matcher_version,
          },
        }
      : {};
    const held = targets.filter((target) => shelves.has(target.target_id));
    if (!measured && (!revision || !held.length)) return { settings, measurement: null };
    if (measured && held.length < targets.length)
      throw unavailable('Selected Commerce target has no active product evidence');
    const measurement = JSON.stringify({
      prompt_target_ids: held.map((target) => target.id),
      ...auditPolicy.commerce_versions,
      targets: await shelves.frozen(trx, scope),
    });
    return { settings, measurement };
  });
