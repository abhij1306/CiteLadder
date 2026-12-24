import { sql } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';

export const CATALOG_FULL = 'catalog_full';
export const CATEGORIES_FULL = 'categories_full';
export const CATALOG_FILE_TOO_LARGE = `The file is larger than the ${policy.commerce.import_max_bytes / 1_000_000} MB limit. Split it into smaller files.`;
export const activeProductLimit = () => {
  const most = policy.commerce.import_catalog_products_max;
  return `${most.toLocaleString('en-US')} active ${most === 1 ? 'product' : 'products'}`;
};
export const refusedForSpace = sql<boolean>`row_outcomes @> ${JSON.stringify([{ error_code: CATALOG_FULL }])}::jsonb`;
export const merchantCatalogLabel = (account: string) => `Merchant Center ${account}`;

export async function fullCatalogs(db: Database, workspaceId: string, connectionId: string) {
  const mappings = await db
    .selectFrom('integration_property_mappings')
    .select(['id', 'project_id', 'property_ref'])
    .where('workspace_id', '=', workspaceId)
    .where('connection_id', '=', connectionId)
    .where('provider', '=', 'merchant_center')
    .where('status', '=', 'active')
    .execute();
  const counted = await Promise.all(
    mappings.map(async (mapping) => {
      const last = await db
        .selectFrom('commerce_csv_imports')
        .select(
          sql<number>`(SELECT count(*)::int FROM jsonb_array_elements(row_outcomes) AS entry WHERE entry->>'error_code' = ${CATALOG_FULL})`.as(
            'products_not_added',
          ),
        )
        .where('workspace_id', '=', workspaceId)
        .where('project_id', '=', mapping.project_id)
        .where('source_format', '=', 'merchant_center')
        .where('filename', '=', merchantCatalogLabel(mapping.property_ref))
        .where('applied_at', 'is not', null)
        .orderBy('applied_at', 'desc')
        .limit(1)
        .executeTakeFirst();
      return last?.products_not_added
        ? ([[mapping.id, { products_not_added: last.products_not_added }]] as const)
        : [];
    }),
  );
  return new Map(counted.flat());
}
