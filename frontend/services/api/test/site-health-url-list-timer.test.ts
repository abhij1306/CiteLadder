import { afterAll, expect, it } from 'vitest';

import { siteWorkerSettings } from '../src/site-health/runtime.ts';
import { SiteHealthWorker } from '../src/workers/site-health-worker.ts';
import { SiteFixtures } from './site-health-fixtures.ts';
import { urlListHarness } from './site-health-url-list-support.ts';
import { testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new SiteFixtures(db);
const { firstCrawl, laterCrawl, observed } = urlListHarness(db, fixtures);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const OLD = ['/a', '/b', '/c'];
const NEW = [...OLD, '/new'];

it('runs from the worker’s maintenance pass, then rests until the next check', async () => {
  const old = await firstCrawl(OLD);
  await laterCrawl(old, NEW);
  const defaults = siteWorkerSettings({});
  const worker = new SiteHealthWorker(db, {
    owner: 'url-list-timer',
    settings: {
      ...defaults,
      backstopInterval: 0,
      reclaimBatch: 0,
      lifecycle: {
        ...defaults.lifecycle,
        stalledSeconds: 0,
        overdueSeconds: 1e9,
        noProgressSeconds: 1e9,
        cancelledWindowSeconds: 0,
        pruneBatch: 0,
      },
    },
  });
  const idle = () => worker.runOnce(1, () => false);
  await idle();
  expect(await observed(old)).toEqual([]);
  const again = await firstCrawl(OLD);
  await laterCrawl(again, NEW);
  await idle();
  expect(await observed(again)).toEqual(OLD);
});
