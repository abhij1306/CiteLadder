import {
  commerceMerchantCenterSchema,
  merchantCenterDestinationSchema,
  merchantCenterIssueSchema,
  type CommerceMerchantCenter,
} from '@citeladder/contracts/commerce-suite';
import { sql } from 'kysely';
import { z } from 'zod';

import type { Database } from '../db/database.ts';
import type { CommerceScope } from './reads.ts';

const destinationsSchema = z.array(merchantCenterDestinationSchema);
const issuesSchema = z.array(merchantCenterIssueSchema);

export function merchantIssueCounts(scope: CommerceScope) {
  const ws = scope.workspaceId,
    project = scope.projectId;
  return sql`
    merchant_run AS (
      SELECT r.id AS sync_run_id FROM integration_sync_runs r
      JOIN integration_connections c
        ON c.workspace_id = r.workspace_id AND c.id = r.connection_id
       AND c.provider = 'merchant_center'
      WHERE r.workspace_id = ${ws} AND r.project_id = ${project}
        AND r.status = 'succeeded' AND r.completed_at IS NOT NULL
      ORDER BY r.completed_at DESC, r.id LIMIT 1
    ),
    merchant_issues AS (
      SELECT s.product_id, sum(s.issue_count)::int AS issues
      FROM merchant_center_product_statuses s
      JOIN merchant_run mr ON mr.sync_run_id = s.sync_run_id
      WHERE s.workspace_id = ${ws} AND s.project_id = ${project} AND s.product_id IS NOT NULL
      GROUP BY s.product_id
    )`;
}

function latestRun(db: Database, scope: CommerceScope) {
  return db
    .selectFrom('integration_sync_runs as r')
    .innerJoin('integration_connections as c', (join) =>
      join.onRef('c.workspace_id', '=', 'r.workspace_id').onRef('c.id', '=', 'r.connection_id'),
    )
    .select(['r.id as sync_run_id', 'r.completed_at as observed_at'])
    .where('r.workspace_id', '=', scope.workspaceId)
    .where('r.project_id', '=', scope.projectId)
    .where('c.provider', '=', 'merchant_center')
    .where('r.status', '=', 'succeeded')
    .where('r.completed_at', 'is not', null)
    .$narrowType<{ observed_at: Date }>()
    .orderBy('r.completed_at', 'desc')
    .orderBy('r.id')
    .limit(1)
    .executeTakeFirst();
}

async function stoppedShort(db: Database, scope: CommerceScope, runId: string) {
  const page = await db
    .selectFrom('integration_import_artifacts')
    .select('id')
    .where('workspace_id', '=', scope.workspaceId)
    .where('sync_run_id', '=', runId)
    .where(sql<boolean>`extract_metadata->>'capped' = 'true'`)
    .limit(1)
    .executeTakeFirst();
  return page !== undefined;
}

export async function merchantCenterPanel(
  db: Database,
  scope: CommerceScope,
  productId: string,
): Promise<CommerceMerchantCenter> {
  const run = await latestRun(db, scope);
  if (!run) return { kind: 'not_synced' };
  const offers = await db
    .selectFrom('merchant_center_product_statuses')
    .select(['offer_id', 'account_ref', 'destinations', 'issues'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('sync_run_id', '=', run.sync_run_id)
    .where('product_id', '=', productId)
    .orderBy('offer_id')
    .orderBy('merchant_product_name')
    .execute();
  const observedAt = run.observed_at.toISOString();
  const [first] = offers;
  if (!first && (await stoppedShort(db, scope, run.sync_run_id))) return { kind: 'not_synced' };
  if (!first) return { kind: 'not_listed', observed_at: observedAt };
  return commerceMerchantCenterSchema.parse({
    kind: 'listed',
    observed_at: observedAt,
    account_ref: first.account_ref,
    offers: offers.map((offer) => ({
      offer_id: offer.offer_id,
      destinations: destinationsSchema.parse(offer.destinations),
      issues: issuesSchema.parse(offer.issues),
    })),
  });
}
