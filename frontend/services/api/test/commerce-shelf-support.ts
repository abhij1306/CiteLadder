import { randomUUID } from 'node:crypto';
import type { Database } from '../src/db/database.ts';
import { auditRuntime } from '../src/audits/config.ts';
import { auditInput } from '../src/audits/inputs.ts';
import { createAudits } from '../src/audits/creation.ts';
import { categoryByName, newProduct, addMembership } from '../src/commerce/catalog-store.ts';
import { auditTenant } from './audit-fixtures.ts';
import { asOwner } from './support.ts';
import type { VisibilityFixtures } from './visibility-fixtures.ts';

export async function shelfAudit(
  db: Database,
  fixtures: VisibilityFixtures,
  workspaces: string[],
  { repetitions, auditScope }: { repetitions: number; auditScope: 'brand' | 'commerce' },
) {
  const t = await auditTenant(db, fixtures),
    foreign = await auditTenant(db, fixtures);
  workspaces.push(t.workspaceId, foreign.workspaceId);
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId };
  const category = await categoryByName(db, scope, 'Shoes');
  const product = await newProduct(db, scope, 'https://shop.example/products/road');
  await db
    .updateTable('commerce_products')
    .set({ name: 'Frozen road shoe', brand: 'Acme', price: '12.50' })
    .where('workspace_id', '=', t.workspaceId)
    .where('project_id', '=', t.projectId)
    .where('id', '=', product.id)
    .execute();
  await addMembership(db, scope, product.id, category.id, null);
  await db
    .insertInto('commerce_prompt_targets')
    .values({
      id: randomUUID(),
      workspace_id: t.workspaceId,
      project_id: t.projectId,
      prompt_id: t.promptId,
      target_kind: 'category',
      target_id: category.id,
      template_version: 'test',
      approved_at: new Date(),
      created_at: new Date(),
    })
    .execute();
  const [auditId] = await createAudits(
    db,
    t.workspaceId,
    auditInput.parse({
      project_id: t.projectId,
      prompt_ids: [t.promptId],
      engines: ['chatgpt'],
      repetitions,
      audit_scope: auditScope,
    }),
    {},
    auditRuntime({}),
  );
  return { t, foreign, product, auditId };
}

export async function cleanupShelf(
  db: Database,
  fixtures: VisibilityFixtures,
  { tasks, workspaces }: { tasks: string[]; workspaces: string[] },
) {
  if (tasks.length && workspaces.length) {
    await db
      .deleteFrom('execution_cost_projections')
      .where('workspace_id', 'in', workspaces)
      .where('task_id', 'in', tasks)
      .execute();
    await asOwner((owner) =>
      owner
        .deleteFrom('provider_attempts')
        .where('workspace_id', 'in', workspaces)
        .where('task_id', 'in', tasks)
        .execute(),
    );
  }
  if (workspaces.length)
    await asOwner((owner) =>
      owner
        .deleteFrom('commerce_recommendation_observations')
        .where('workspace_id', 'in', workspaces)
        .execute(),
    );
  await fixtures.cleanup();
  tasks.length = 0;
  workspaces.length = 0;
}
