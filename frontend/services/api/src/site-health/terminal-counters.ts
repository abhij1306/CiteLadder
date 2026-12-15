import { ACTIVE_CRAWL_STATUSES } from '@citeladder/contracts/site-health';

import type { Database } from '../db/database.ts';
import { isTerminal } from './reads/crawl.ts';
import { taskCounters } from './reads/crawl-counters.ts';
import type { Crawl } from './site-task.ts';

export async function persistTerminalCounters(db: Database, crawl: Crawl): Promise<void> {
  if (!isTerminal(crawl)) throw new TypeError('Only a terminal crawl persists its counters');
  const counters = await taskCounters(db, crawl);
  await db
    .updateTable('site_crawls')
    .set({ terminal_counters: JSON.stringify(counters) })
    .where('workspace_id', '=', crawl.workspace_id)
    .where('id', '=', crawl.id)
    .execute();
}

export async function refreshTerminalCounters(db: Database, crawl: Crawl): Promise<void> {
  if (isTerminal(crawl)) await persistTerminalCounters(db, crawl);
}

export async function persistLiveCounters(db: Database, crawl: Crawl): Promise<void> {
  await db.connection().execute(async (conn) => {
    const counters = await taskCounters(conn, crawl);
    await conn
      .updateTable('site_crawls')
      .set({ live_counters: JSON.stringify(counters) })
      .where('workspace_id', '=', crawl.workspace_id)
      .where('id', '=', crawl.id)
      .where('status', 'in', ACTIVE_CRAWL_STATUSES)
      .execute();
  });
}
