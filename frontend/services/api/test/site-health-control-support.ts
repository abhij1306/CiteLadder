import { vi } from 'vitest';

import type { Database } from '../src/db/database.ts';
import { createCrawl } from '../src/site-health/planner.ts';
import { FinalizeFixtures } from './site-health-finalize-fixtures.ts';
import type { Tenant } from './visibility-fixtures.ts';

export function controlHarness(db: Database) {
  const fixtures = new FinalizeFixtures(db);
  return {
    fixtures,
    /** The operator's workspace-wide monitored-URL limit. */
    allow(_tenant: Tenant, limit: number) {
      vi.stubEnv('SITE_HEALTH_MONITORED_URL_LIMIT', String(limit));
    },
    create(tenant: Tenant, options: Record<string, unknown> = {}) {
      return db
        .transaction()
        .execute((trx) =>
          createCrawl(trx, tenant.workspaceId, { project_id: tenant.projectId, ...options }),
        );
    },
    async cleanup() {
      vi.unstubAllEnvs();
      await fixtures.cleanup();
    },
  };
}
