import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';

import { policy } from '../src/config.ts';
import type { Database } from '../src/db/database.ts';
import { computeOffThread } from '../src/workers/compute-thread.ts';
import { testConfig, testDatabase } from './support.ts';

const catalogs: { alone_min_chars: number } = policy.commerce.catalog_read;
const POLL_MS = 20;
const RESTED_MS = 100;
const HELD_MS = 1000;

async function untilEveryConnectionRests(watcher: Database, name: string) {
  let seen = false;
  for (;;) {
    const { rows } = await sql<{ state: string; ms: number }>`
      select state, extract(epoch from clock_timestamp() - state_change)::float8 * 1000 as ms
      from pg_stat_activity where application_name = ${name}`.execute(watcher);
    seen ||= rows.length > 0;
    if (rows.some(({ state, ms }) => state === 'idle in transaction' && ms >= HELD_MS))
      throw new Error('A transaction stayed open while the work waited to compute');
    if (seen && rows.every(({ state, ms }) => state === 'idle' && ms >= RESTED_MS)) return;
    await new Promise((resolve) => {
      setTimeout(resolve, POLL_MS);
    });
  }
}

export async function whileComputeIsBusy<T>(work: (db: Database) => Promise<T>) {
  const name = `busy-${randomUUID()}`;
  const url = new URL(testConfig().databaseUrl);
  url.searchParams.set('application_name', name);
  const db = testDatabase(testConfig({ DATABASE_URL: url.href }));
  const watcher = testDatabase();
  const readsAlone = catalogs.alone_min_chars;
  catalogs.alone_min_chars = 0;
  const held = new AbortController();
  const busy = computeOffThread(new URL('./compute-thread-entry.ts', import.meta.url), 'wait', {
    memoryMb: 64,
    timeoutMs: 10_000,
    signal: held.signal,
  }).catch(() => undefined);
  try {
    const [, result] = await Promise.all([
      untilEveryConnectionRests(watcher, name).finally(() => held.abort()),
      work(db),
    ]);
    return result;
  } finally {
    catalogs.alone_min_chars = readsAlone;
    await busy;
    await Promise.all([db.destroy(), watcher.destroy()]);
  }
}
