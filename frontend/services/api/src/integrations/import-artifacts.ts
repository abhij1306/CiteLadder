import type { Insertable } from 'kysely';

import type { Database } from '../db/database.ts';
import type { IntegrationImportArtifacts } from '../generated/db-schema.ts';

export async function insertImportArtifact(
  trx: Database,
  artifact: Insertable<IntegrationImportArtifacts>,
): Promise<void> {
  await trx.insertInto('integration_import_artifacts').values(artifact).execute();
}
