import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';

import { pruneSupersededMetricRows } from '../src/workers/integration-metric-rows.ts';
import { ingestReferrals } from '../src/referrals/ingest.ts';
import { Fixtures, testDatabase } from './support.ts';
import { importSeed, metric, task, tenant, WINDOW, type Tenant } from './traffic-fixtures.ts';
import type { ImportSeed } from './referral-fixtures.ts';

const db = testDatabase(),
  fixtures = new Fixtures(db);
const context = { db, maxAttempts: 3, checkCancelled: async () => {} };
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

async function syncRun(seed: ImportSeed, revision: number) {
  return db
    .selectFrom('integration_sync_runs')
    .select(['id', 'workspace_id', 'project_id', 'property_ref'])
    .select([
      sql<string>`window_start::text`.as('window_start'),
      sql<string>`window_end::text`.as('window_end'),
    ])
    .where('connection_id', '=', seed.connectionId)
    .where('resync_seq', '=', revision)
    .executeTakeFirstOrThrow();
}

async function rowIds(t: Tenant) {
  return (
    await db
      .selectFrom('integration_metric_rows')
      .select('id')
      .where('project_id', '=', t.projectId)
      .execute()
  )
    .map((row) => row.id)
    .sort();
}

describe('superseded metric row pruning', () => {
  it('deletes only rows older than the selected complete revision, within the run project', async () => {
    const t = await tenant(db, fixtures);
    const seed = await importSeed(db, t);
    await metric(db, seed, { revision: 0 });
    const selected = await metric(db, seed, { revision: 1 });
    const running = await metric(db, seed, { revision: 2 });
    const newest = await syncRun(seed, 2);
    await db
      .updateTable('integration_sync_runs')
      .set({ status: 'running' })
      .where('id', '=', newest.id)
      .execute();
    const other = await tenant(db, fixtures);
    const otherSeed = await importSeed(db, other);
    const untouched = [
      await metric(db, otherSeed, { revision: 0 }),
      await metric(db, otherSeed, { revision: 1 }),
    ].sort();

    expect(await pruneSupersededMetricRows(db, newest)).toBe(1);
    expect(await rowIds(t)).toEqual([selected, running].sort());
    expect(await rowIds(other)).toEqual(untouched);
    expect(await pruneSupersededMetricRows(db, newest)).toBe(0);
  });
});

describe('referral ingest', () => {
  it('ingests every selected row of an artifact across keyset pages', async () => {
    const t = await tenant(db, fixtures);
    const seed = await importSeed(db, t, 'ga4_referrer_daily');
    const run = await syncRun(seed, 0);
    const day = WINDOW[1];
    const count = 1001;
    await db
      .insertInto('integration_metric_rows')
      .values(
        Array.from({ length: count }, (_, i) => ({
          id: randomUUID(),
          workspace_id: t.workspaceId,
          project_id: t.projectId,
          property_ref: run.property_ref,
          provider: 'ga4',
          dataset: seed.dataset,
          date: day,
          dimension_key: `https://chatgpt.com/page-${i} | ${day.replaceAll('-', '')}`,
          metrics: JSON.stringify({ sessions: 1 }),
          source_artifact_id: seed.artifactId,
          resync_seq: 0,
          importer_version: 'test',
          created_at: new Date(),
        })),
      )
      .execute();
    await ingestReferrals(
      {
        ...(await task(db, t, 'ingest_referrals', [day, day])),
        payload: { import_artifact_id: seed.artifactId },
      },
      context,
    );
    const events = await db
      .selectFrom('referral_events')
      .select(sql<number>`count(*)::integer`.as('count'))
      .where('project_id', '=', t.projectId)
      .where('import_id', '=', seed.artifactId)
      .executeTakeFirstOrThrow();
    expect(events.count).toBe(count);
  });
});
