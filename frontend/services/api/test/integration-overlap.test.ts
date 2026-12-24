import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { IntegrationClient } from '../src/integrations/client.ts';
import { integrationSettings } from '../src/integrations/config.ts';
import { IntegrationWorker } from '../src/workers/integration-worker.ts';
import { seedIntegrationRun } from './integration-fixtures.ts';
import { Fixtures, testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new Fixtures(db);
const settings = integrationSettings({});
let ownerId: string;

beforeAll(async () => {
  ownerId = await fixtures.user();
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

type Seeded = Awaited<ReturnType<typeof seedIntegrationRun>>;

async function secondRun(seeded: Seeded) {
  const first = await db
    .selectFrom('integration_sync_runs')
    .selectAll()
    .where('id', '=', seeded.runId)
    .executeTakeFirstOrThrow();
  const id = randomUUID();
  await db
    .insertInto('integration_sync_runs')
    .values({
      ...first,
      id,
      idempotency_key: `sync-test:${id}`,
      window_start: new Date('2026-07-19T00:00:00Z'),
      resync_seq: first.resync_seq + 1,
    })
    .execute();
  return id;
}

function heldClient(arrived: () => void, open: Promise<void>) {
  const hold = async () => {
    arrived();
    await open;
  };
  const client = new IntegrationClient(
    {},
    {
      fetch: async () => {
        await hold();
        return Response.json({
          products: [
            {
              name: 'accounts/424242/products/en~US~road',
              offerId: 'road',
              productAttributes: {
                title: 'Acme Road Runner',
                link: 'https://shop.example/products/road',
              },
            },
          ],
        });
      },
      sleep: async () => {},
    },
  );
  client.page = async (provider) => {
    await hold();
    const metadata = { timeZone: 'Europe/Berlin', currencyCode: 'EUR' };
    return { payload: provider === 'ga4' ? { rows: [], metadata } : { rows: [] }, rawRowCount: 0 };
  };
  return client;
}

const waitingOn = async (pid: number) => {
  const { rows } = await sql<{ waiting: number }>`
    with recursive blocked as (
      select pid from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))
      union select a.pid from pg_stat_activity a join blocked b on b.pid = any(pg_blocking_pids(a.pid))
    ) select count(*)::int as waiting from blocked`.execute(db);
  return rows[0]!.waiting;
};

describe('two syncs of one property storing a page at the same moment', () => {
  it.each(['ga4', 'gsc', 'bing', 'merchant_center'] as const)(
    'both finish for %s',
    async (provider) => {
      const seeded = await seedIntegrationRun({ db, fixtures, ownerId, provider });
      const runIds = [seeded.runId, await secondRun(seeded)];
      let arrivals = 0;
      const { promise: open, resolve: release } = Promise.withResolvers<void>();
      const work = runIds.map((runId) =>
        new IntegrationWorker(
          db,
          heldClient(() => (arrivals += 1), open),
          settings,
          async () => 'recorded-token',
          { workspaceId: seeded.workspaceId, runId },
        ).runOnce(),
      );
      await vi.waitFor(() => expect(arrivals).toBe(2), 4000);
      await db.transaction().execute(async (trx) => {
        const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx);
        await trx
          .selectFrom('workspaces')
          .select('id')
          .where('id', '=', seeded.workspaceId)
          .forUpdate()
          .execute();
        release();
        await vi.waitFor(async () => expect(await waitingOn(rows[0]!.pid)).toBe(2), 4000);
      });
      await Promise.all(work);
      expect(
        await db
          .selectFrom('integration_sync_runs')
          .select(['status', 'error_detail'])
          .where('id', 'in', runIds)
          .execute(),
      ).toEqual([
        { status: 'succeeded', error_detail: '' },
        { status: 'succeeded', error_detail: '' },
      ]);
    },
  );
});
