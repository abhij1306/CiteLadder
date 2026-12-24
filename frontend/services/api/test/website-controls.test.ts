import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDiscovery, discoveryRow } from '../src/projects/discovery.ts';
import { discoveryCreate } from '../src/projects/discovery-inputs.ts';
import { projectCreate } from '../src/projects/inputs.ts';
import { refreshLogos } from '../src/projects/logo-refresh.ts';
import { createProject } from '../src/projects/service.ts';
import type { WebsiteFetcher } from '../src/safe-fetch.ts';
import { DiscoveryWorker } from '../src/workers/discovery-worker.ts';
import { Fixtures, testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new Fixtures(db);
const run = randomUUID();
const blocked = `blocked-${run}.com`;
const open = `open-${run}.com`;
let owner: { userId: string; workspaceId: string };

beforeAll(async () => {
  const userId = await fixtures.user();
  const workspaceId = await fixtures.ownedWorkspace(userId);
  owner = { userId, workspaceId };
  await db
    .insertInto('web_acquisition_controls')
    .values({
      domain: blocked,
      blocked: true,
      reason: 'test-only',
      actor_id: userId,
      updated_at: new Date(),
    })
    .execute();
});
afterAll(async () => {
  await db.deleteFrom('web_acquisition_controls').where('domain', '=', blocked).execute();
  await db.deleteFrom('brand_logo_assets').where('domain', 'in', [blocked, open]).execute();
  await fixtures.cleanup();
  await db.destroy();
});

function network(page: { contentType: string; body: Buffer }) {
  const requested = new Set<string>();
  const fetcher: WebsiteFetcher = async (url, options) => {
    await options?.authorize?.(new URL(url));
    requested.add(new URL(url).hostname);
    return { url, status: 200, ...page };
  };
  return { requested, fetcher };
}

it('refreshes no logo from a website the operator has blocked', async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const { requested, fetcher } = network({ contentType: 'image/png', body: png });
  for (const website of [blocked, open]) {
    const project = await createProject(
      db,
      owner.workspaceId,
      owner.userId,
      projectCreate.parse({ name: 'Logo', brand_name: 'Logo', website_url: website }),
    );
    await refreshLogos(db, { workspaceId: owner.workspaceId, projectId: project.id }, fetcher);
  }
  expect([...requested]).toEqual([open]);
});

it('researches no brand on a website the operator has blocked', async () => {
  const { requested, fetcher } = network({
    contentType: 'text/html',
    body: Buffer.from(
      '<title>Acme</title><main><p>Acme sells analytics to small teams.</p></main>',
    ),
  });
  const worker = new DiscoveryWorker(db, { fetcher, gateway: null, env: {} });
  const research = async (website_url: string) => {
    const input = discoveryCreate.parse({
      brand_name: 'Acme',
      website_url,
      primary_market: 'US',
    });
    const row = await createDiscovery(db, owner.workspaceId, input, randomUUID());
    await worker.runOnce('website-controls', {
      workspaceId: owner.workspaceId,
      discoveryId: row.id,
    });
    return (await discoveryRow(db, owner.workspaceId, row.id)).status;
  };
  expect(await research(blocked)).toBe('running');
  expect([...requested]).toEqual([]);
  expect(await research(open)).toBe('ready');
  expect(requested).toContain(open);
});
