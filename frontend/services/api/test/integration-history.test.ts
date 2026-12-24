import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { addDays } from '../src/calendar-days.ts';
import { IntegrationClient } from '../src/integrations/client.ts';
import { integrationPolicy } from '../src/integrations/config.ts';
import {
  enqueueHistoryBackfill,
  extendGrantedHistory,
} from '../src/integrations/history-backfill.ts';
import { enqueueSyncRun } from '../src/integrations/sync.ts';
import { IntegrationDispatcher } from '../src/workers/integration-dispatcher.ts';
import { seedIntegrationTarget } from './integration-fixtures.ts';
import { Fixtures, testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new Fixtures(db);
const secrets = new IntegrationClient({}).secrets;
let ownerId: string;
beforeAll(async () => {
  ownerId = await fixtures.user();
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

async function sweep() {
  while (await extendGrantedHistory(db, () => true)); // NOSONAR
}
const finish = ({ mappingId }: { mappingId: string }) =>
  db
    .updateTable('integration_sync_runs')
    .set({ status: 'succeeded' })
    .where('mapping_id', '=', mappingId)
    .where('status', '=', 'queued')
    .execute();

const seedTarget = (provider: 'gsc' | 'ga4' | 'bing' = 'gsc') =>
  seedIntegrationTarget({ db, fixtures, ownerId, provider });
type Target = Awaited<ReturnType<typeof seedTarget>>;

/** A property whose first import covered only the last 30 days. */
const importRecentDays = (target: Target) => {
  const today = new Date().toISOString().slice(0, 10);
  return enqueueSyncRun(db, {
    ...target,
    windowStart: addDays(today, -30),
    windowEnd: addDays(today, -1),
    syncKind: 'backfill',
  });
};

describe('imported history', () => {
  it.each(['gsc', 'ga4'] as const)(
    'imports the whole history %s keeps, in adjoining windows and once',
    async (provider) => {
      const target = { ...(await seedTarget(provider)), provider };
      await enqueueHistoryBackfill(db, target);
      const windows = async () =>
        await db
          .selectFrom('integration_sync_runs')
          .select([
            sql<number>`window_end - window_start + 1`.as('days'),
            sql<string>`window_start::text`.as('from'),
            sql<string>`window_end::text`.as('through'),
          ])
          .where('mapping_id', '=', target.mappingId)
          .orderBy('window_start')
          .execute();
      const imported = await windows();
      await finish(target);
      await sweep();
      expect(await windows()).toHaveLength(imported.length);
      expect(imported.reduce((sum, window) => sum + window.days, 0)).toBe(
        integrationPolicy.history_provider_max_days[provider],
      );
      for (const [index, window] of imported.entries())
        if (index > 0) expect(window.from).toBe(addDays(imported[index - 1]!.through, 1));
    },
  );

  it('leaves connected properties alone unless switched on, then queues one window a pass', async () => {
    const target = { ...(await seedTarget('ga4')), provider: 'ga4' };
    await importRecentDays(target);
    await finish(target);
    const queued = async () =>
      (
        await db
          .selectFrom('integration_sync_runs')
          .select(sql<string>`window_end::text`.as('through'))
          .where('mapping_id', '=', target.mappingId)
          .where('status', '=', 'queued')
          .execute()
      ).map((run) => run.through);
    const dispatch = (automatic?: { historyExtension: boolean }) =>
      new IntegrationDispatcher(db, { secrets, revoke: vi.fn() }, automatic).runOnce();
    await dispatch();
    expect(await queued()).toEqual([]);
    const [newest] = await db
      .selectFrom('integration_sync_runs')
      .select(sql<string>`window_start::text`.as('from'))
      .where('mapping_id', '=', target.mappingId)
      .execute();
    await dispatch({ historyExtension: true });
    await dispatch({ historyExtension: true });
    expect(await queued()).toEqual([addDays(newest!.from, -1)]);
  });

  it('imports a failed older window again, a day apart and three times at most', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const at = (days: number) => addDays(today, days);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${today}T20:00:00Z`) });
    const target = { ...(await seedTarget()), provider: 'gsc' };
    await importRecentDays(target);
    await finish(target);
    const failing = async () => {
      await sweep();
      const tries = await db
        .updateTable('integration_sync_runs')
        .set({ status: 'failed' })
        .where('mapping_id', '=', target.mappingId)
        .where('window_start', '=', new Date(`${at(-480)}T00:00:00Z`))
        .returning('id')
        .execute();
      return tries.length;
    };
    const tries = [await failing(), await failing()];
    for (const days of [1, 2, 3, 9]) {
      vi.setSystemTime(new Date(`${at(days)}T21:00:00Z`));
      tries.push(await failing()); // NOSONAR
    }
    expect(tries).toEqual([1, 1, 2, 3, 3, 3]);
  });

  it('goes on to the next property when one cannot be extended', async () => {
    const [broken, target] = [await seedTarget(), await seedTarget('bing')];
    for (const property of [
      { ...broken, provider: 'gsc' },
      { ...target, provider: 'bing' },
    ]) {
      await importRecentDays(property); // NOSONAR
      await finish(property); // NOSONAR
    }
    await db
      .updateTable('integration_property_mappings')
      .set({ reporting_timezone: 'Not/AZone' })
      .where('id', '=', broken.mappingId)
      .execute();
    await sweep();
    const windows = async ({ mappingId }: Target) =>
      (
        await db
          .selectFrom('integration_sync_runs')
          .select('id')
          .where('mapping_id', '=', mappingId)
          .execute()
      ).length;
    expect([await windows(broken), await windows(target)]).toEqual([1, 2]);
  });
});
