import { afterAll, expect, it } from 'vitest';
import { pruneSupersededCancelledTasks } from '../src/site-health/lifecycle.ts';
import { SiteFixtures } from './site-health-fixtures.ts';
import { testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new SiteFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

async function cancelledTask(seed: Awaited<ReturnType<SiteFixtures['crawl']>>, attempts: number) {
  const id = await fixtures.task(seed, 'analyze');
  await db
    .updateTable('site_crawl_tasks')
    .set({ status: 'cancelled', error_code: 'cancelled', attempt_count: attempts })
    .where('id', '=', id)
    .execute();
  return id;
}

const remaining = async (ids: string[]) =>
  (await db.selectFrom('site_crawl_tasks').select('id').where('id', 'in', ids).execute())
    .map((row) => row.id)
    .sort();

it('drops only never-started tasks of a published cancelled crawl once a newer published crawl replaces it', async () => {
  const seed = await fixtures.crawl('cancelled');
  await fixtures.snapshot(seed);
  const untried = await cancelledTask(seed, 0);
  const tried = await cancelledTask(seed, 1);
  const unpublished = await fixtures.crawl('cancelled');
  const unpublishedTask = await cancelledTask(unpublished, 0);
  const all = [untried, tried, unpublishedTask];

  await pruneSupersededCancelledTasks(db, 100);
  expect(await remaining(all)).toEqual([...all].sort());

  const later = { created_at: new Date(Date.now() + 1000) };
  await fixtures.sibling(seed, { status: 'running', ...later });
  await fixtures.sibling(seed, {
    status: 'completed',
    configuration: JSON.stringify({ page_rerun: true }),
    ...later,
  });
  await pruneSupersededCancelledTasks(db, 100);
  expect(await remaining(all)).toEqual([...all].sort());

  await fixtures.sibling(seed, { status: 'completed', ...later });
  await fixtures.sibling(unpublished, { status: 'completed', ...later });
  await pruneSupersededCancelledTasks(db, 100);
  expect(await remaining(all)).toEqual([tried, unpublishedTask].sort());
});
