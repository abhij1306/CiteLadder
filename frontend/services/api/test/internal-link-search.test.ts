import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';

import { actionFixture, type ActionSeed } from './action-support.ts';
import { testDatabase } from './support.ts';
import { loadLinkPages } from '../src/site-health/internal-link-pages.ts';
import { searchSignals } from '../src/site-health/internal-link-search.ts';

const db = testDatabase();
const seeds: ActionSeed[] = [];
afterAll(async () => {
  for (const seed of seeds) {
    await db.deleteFrom('workspaces').where('id', '=', seed.workspace_id).execute();
    await db.deleteFrom('users').where('id', '=', seed.user_id).execute();
  }
  await db.destroy();
});

async function connectSearchConsole(seed: ActionSeed) {
  const now = new Date();
  const grantId = randomUUID();
  const connectionId = randomUUID();
  await db
    .insertInto('integration_oauth_grants')
    .values({
      id: grantId,
      workspace_id: seed.workspace_id,
      transport: 'google_oauth',
      access_token_encrypted: 'recorded-access-token',
      refresh_token_encrypted: 'recorded-refresh-token',
      token_expires_at: new Date(Date.now() + 3_600_000),
      token_revision: 1,
      refresh_claim_id: null,
      refresh_claim_expires_at: null,
      granted_scopes: JSON.stringify([]),
      status: 'connected',
      created_at: now,
      updated_at: now,
    })
    .execute();
  await db
    .insertInto('integration_connections')
    .values({
      id: connectionId,
      workspace_id: seed.workspace_id,
      grant_id: grantId,
      provider: 'gsc',
      label: 'Search Console',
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
      id: randomUUID(),
      workspace_id: seed.workspace_id,
      connection_id: connectionId,
      provider: 'gsc',
      property_ref: 'https://example.test',
      project_id: seed.project_id,
      status: 'active',
      created_at: now,
      updated_at: now,
    })
    .execute();
}

async function storeQueries(
  seed: ActionSeed,
  siteUrlId: string,
  rows: { query: string; impressions: number; position: number; day: string }[],
) {
  const snapshotId = randomUUID();
  const at = new Date();
  await db
    .insertInto('query_evidence_snapshots')
    .values({
      id: snapshotId,
      workspace_id: seed.workspace_id,
      project_id: seed.project_id,
      window_start: new Date('2026-11-01'),
      window_end: new Date('2026-11-30'),
      source_hash: snapshotId,
      supersedes_snapshot_id: null,
      state: 'available',
      source_metric_row_ids: '[]',
      source_artifact_ids: '[]',
      coverage: '{}',
      limitations: '[]',
      analyzer_version: 'test',
      resolver_version: 'test',
      created_at: at,
    })
    .execute();
  await db
    .insertInto('query_evidence_rows')
    .values(
      rows.map((row) => ({
        id: randomUUID(),
        snapshot_id: snapshotId,
        workspace_id: seed.workspace_id,
        project_id: seed.project_id,
        date: row.day,
        normalized_query: row.query,
        observed_page_url: 'https://example.test/page',
        site_url_id: siteUrlId,
        resolved_page_url: 'https://example.test/page',
        resolution_outcome: 'resolved',
        resolution_candidates: '[]',
        property_ref: 'https://example.test',
        impressions: row.impressions,
        clicks: 1,
        ctr: null,
        position: row.position,
        source_metric_row_id: randomUUID(),
        source_artifact_id: randomUUID(),
        importer_version: 'test',
        resolver_version: 'test',
        created_at: at,
      })),
    )
    .execute();
}

describe('internal link Search Console signals', () => {
  it('keeps not connected, connected without queries and stored queries distinct', async () => {
    const seed = await actionFixture<ActionSeed>('content');
    seeds.push(seed);
    const scope = { workspaceId: seed.workspace_id, projectId: seed.project_id };
    expect((await searchSignals(db, scope)).state).toBe('not_connected');
    await connectSearchConsole(seed);
    expect(await searchSignals(db, scope)).toEqual({ state: 'no_query_data', pages: new Map() });
    const { pages } = await loadLinkPages(db, scope, seed.crawl_id);
    const target = pages[0]!;
    await storeQueries(seed, target.site_url_id, [
      { query: 'soil test kit', impressions: 30, position: 6, day: '2026-11-02' },
      { query: 'soil test kit', impressions: 10, position: 10, day: '2026-11-03' },
      { query: 'garden soil', impressions: 60, position: 12, day: '2026-11-03' },
      { query: 'unseen query', impressions: 0, position: 40, day: '2026-11-03' },
    ]);
    const signals = await searchSignals(db, scope);
    expect(signals.state).toBe('available');
    expect(signals.pages.get(target.site_url_id)).toEqual({
      impressions: 100,
      position: 10,
      queries: ['garden soil', 'soil test kit'],
    });
    const loaded = await loadLinkPages(db, scope, seed.crawl_id);
    expect(loaded.selection).toMatchObject({ search_console: 'available', pages_with_search: 1 });
    expect(loaded.context[target.analysis_id]!.queries).toEqual(['garden soil', 'soil test kit']);
  });
});
