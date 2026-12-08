import { randomUUID } from 'node:crypto';

import type { Database } from '../src/db/database.ts';
import { seedProject } from './referral-fixtures.ts';
import type { Fixtures } from './support.ts';

type SeedArgs = {
  db: Database;
  fixtures: Fixtures;
  ownerId: string;
  provider?: 'gsc' | 'ga4' | 'bing' | 'merchant_center';
};

const propertyRefs = {
  gsc: 'https://example.test',
  bing: 'https://example.test',
  ga4: '123456789',
  merchant_center: '424242',
} as const;

export async function seedIntegrationTarget({ db, fixtures, ownerId, provider = 'gsc' }: SeedArgs) {
  const workspaceId = await fixtures.joinedWorkspace(ownerId);
  const projectId = await seedProject(db, workspaceId);
  const grantId = randomUUID();
  const connectionId = randomUUID();
  const mappingId = randomUUID();
  const now = new Date();
  await db
    .insertInto('integration_oauth_grants')
    .values({
      id: grantId,
      workspace_id: workspaceId,
      transport: provider === 'bing' ? 'microsoft_oauth' : 'google_oauth',
      access_token_encrypted: 'recorded-access-token',
      refresh_token_encrypted: 'recorded-refresh-token',
      token_expires_at: new Date(Date.now() + 3_600_000),
      token_revision: 1,
      refresh_claim_id: null,
      refresh_claim_expires_at: null,
      granted_scopes: JSON.stringify(['https://www.googleapis.com/auth/webmasters.readonly']),
      status: 'connected',
      created_at: now,
      updated_at: now,
    })
    .execute();
  await db
    .insertInto('integration_connections')
    .values({
      id: connectionId,
      workspace_id: workspaceId,
      grant_id: grantId,
      provider,
      label: 'Recorded Search Console',
      account_ref: 'https://example.test',
      dataset_capabilities: JSON.stringify({}),
      last_synced_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await db
    .insertInto('integration_property_mappings')
    .values({
      id: mappingId,
      workspace_id: workspaceId,
      connection_id: connectionId,
      provider,
      property_ref: propertyRefs[provider],
      project_id: projectId,
      status: 'active',
      created_at: now,
      updated_at: now,
    })
    .execute();
  return {
    workspaceId,
    projectId,
    grantId,
    connectionId,
    mappingId,
    provider,
    propertyRef: propertyRefs[provider],
  };
}

export async function seedIntegrationRun(args: SeedArgs) {
  const { db } = args;
  const target = await seedIntegrationTarget(args);
  const { workspaceId, projectId, connectionId, mappingId, propertyRef } = target;
  const runId = randomUUID();
  const now = new Date();
  await db
    .insertInto('integration_sync_runs')
    .values({
      id: runId,
      workspace_id: workspaceId,
      connection_id: connectionId,
      mapping_id: mappingId,
      property_ref: propertyRef,
      project_id: projectId,
      sync_kind: 'on_demand',
      window_start: new Date('2026-07-20T00:00:00Z'),
      window_end: new Date('2026-07-21T00:00:00Z'),
      resync_seq: 1,
      idempotency_key: `sync-test:${runId}`,
      status: 'queued',
      priority: 0,
      randomized_position: 0,
      available_at: now,
      attempt_count: 0,
      max_attempts: 4,
      lease_owner: null,
      lease_expires_at: null,
      heartbeat_at: null,
      error_code: '',
      error_detail: '',
      created_at: now,
      updated_at: now,
      completed_at: null,
    })
    .execute();

  return { ...target, runId };
}
