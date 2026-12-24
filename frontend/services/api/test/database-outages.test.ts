import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadWorkerSettings } from '../src/config/analytics.ts';
import { AnalyticsWorker } from '../src/workers/analytics-worker.ts';
import { enqueue } from './referral-fixtures.ts';
import { discoveryCreate } from '../src/projects/discovery-inputs.ts';
import { createDiscovery } from '../src/projects/discovery.ts';
import { databaseFaultRetrySeconds, withTaskCalls } from '../src/queue/task-calls.ts';
import type { WebsiteFetcher } from '../src/safe-fetch.ts';
import { DiscoveryWorker } from '../src/workers/discovery-worker.ts';
import { databaseGateway } from './database-gateway.ts';
import { databaseFault, testConfig, testDatabase } from './support.ts';
import { VisibilityFixtures } from './visibility-fixtures.ts';

const db = testDatabase();
const fixtures = new VisibilityFixtures(db);
let proxy: Awaited<ReturnType<typeof databaseGateway>>;
let through: ReturnType<typeof testDatabase>;
beforeEach(async () => {
  vi.stubEnv('KEENABLE_API_KEY', 'test-only');
  proxy = await databaseGateway();
  through = testDatabase(testConfig({ DATABASE_URL: proxy.url }));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await through.destroy();
  await proxy.stop();
  await fixtures.cleanup();
});
afterAll(() => db.destroy());

/** A search and page-read service that finds one page about the brand. */
function research() {
  const searches: unknown[] = [];
  const page = { url: 'https://runnerblog.net/acme-review', title: 'Acme review' };
  const transport = vi.fn((url: unknown) => {
    const searching = String(url).endsWith('/v1/search');
    if (searching) searches.push(url);
    const result = searching
      ? { ...page, snippet: 'Acme Corp shoes' }
      : { ...page, content: 'Acme Corp sells shoes.' };
    return Promise.resolve(Response.json({ results: [result] }));
  });
  return { transport, searches };
}

type Lane = 'analytics_tasks' | 'brand_discovery_tasks';

async function untilSettled(lane: Lane, workspaceId: string, run: () => Promise<unknown>) {
  for (let runs = 1; runs <= 50; runs += 1) {
    await run(); // NOSONAR
    const row = await db // NOSONAR
      .selectFrom(lane)
      .select(['id', 'status', 'available_at', 'created_at'])
      .where('workspace_id', '=', workspaceId)
      .orderBy('created_at')
      .executeTakeFirstOrThrow();
    if (row.status !== 'retry_wait') return { runs, status: row.status };
    const waited = Math.max(0, row.available_at.getTime() - Date.now());
    await db // NOSONAR
      .updateTable(lane)
      .set({
        available_at: new Date(0),
        created_at: new Date(row.created_at.getTime() - waited),
      })
      .where('id', '=', row.id)
      .execute();
  }
  return { runs: 50, status: 'endless' };
}

describe('work already paid for', () => {
  it('researches a brand no more often than its attempts allow', async () => {
    const t = await fixtures.tenant();
    const input = { brand_name: 'Acme', website_url: 'acme.com', primary_market: 'US' };
    await createDiscovery(db, t.workspaceId, discoveryCreate.parse(input), randomUUID());
    const fetcher: WebsiteFetcher = async (url) => ({
      url,
      status: 200,
      contentType: 'text/html',
      body: Buffer.from('<html><title>Acme</title><body>Acme shoes</body></html>'),
    });
    const { transport, searches } = research();
    const env = { KEENABLE_API_KEY: 'test-only' };
    const ended = await untilSettled('brand_discovery_tasks', t.workspaceId, async () => {
      proxy.drop('insert into "brand_research_snapshots"', 1);
      await new DiscoveryWorker(through, { fetcher, transport, gateway: null, env }).runOnce(
        randomUUID(),
        undefined,
      );
    });
    expect(searches.length).toBeGreaterThan(0);
    expect(ended).toEqual({ runs: 3, status: 'failed' });
  });

  it.each([
    { minutes: 1, status: 'succeeded' },
    { minutes: 10, status: 'succeeded' },
    { minutes: 420, status: 'failed' },
  ])('ends free work as $status after $minutes minutes of faults', async ({ minutes, status }) => {
    const { workspaceId, projectId } = await fixtures.tenant();
    const id = await enqueue(db, { workspaceId, projectId, kind: 'ingest_referrals', payload: {} });
    const until = async () => {
      const { created_at: created } = await db
        .selectFrom('analytics_tasks')
        .select('created_at')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      if (Date.now() - created.getTime() < minutes * 60_000) throw databaseFault('57P01');
    };
    const worker = new AnalyticsWorker(db, loadWorkerSettings({}), {
      taskScope: { workspaceId, taskIds: [id] },
      executors: { ingest_referrals: until },
    });
    const ended = await untilSettled('analytics_tasks', workspaceId, () => worker.runOnce());
    expect(ended.status).toBe(status);
    expect(ended.runs).toBeLessThan(45);
  });

  it('knows a request that left the process, whoever sent it', async () => {
    const server = createServer((_, response) => response.end('ok')).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const at = new Date();
    const wait = () => databaseFaultRetrySeconds(databaseFault('57P01'), { since: at, at });
    const waits = await withTaskCalls(randomUUID(), async () => {
      const before = wait();
      await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      return [before, wait()];
    });
    server.close();
    expect(waits).toEqual([30, null]);
    expect(wait()).toBeNull();
  });
});
