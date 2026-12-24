import { sql, type RawBuilder } from 'kysely';

import { policy } from '../../config.ts';
import type { Database } from '../../db/database.ts';
import type { Crawl } from './crawl.ts';
import { inventoryReads } from './inventory-reads.ts';

export async function readPagesAhead(db: Database, crawl: Crawl): Promise<void> {
  const { pages_export_page_size: onePage, pages_export_ahead_max_urls: most } =
    policy.site_health.reads;
  if (crawl.discovered_url_count <= onePage || crawl.discovered_url_count > most) return;
  const read = (query: RawBuilder<unknown>) =>
    inventoryReads.run(crawl.workspace_id, () => query.execute(db));
  await read(sql`
    -- In the order of the disk: the windows of an export look up every page at a random place,
    -- which takes minutes when nothing is cached. The ctid is only in the table itself.
    select count(u.ctid) from (
      select ctid from site_urls
      where workspace_id = ${crawl.workspace_id} and project_id = ${crawl.project_id}
      limit ${most}
    ) u`);
  await read(sql`
    select count(a.ctid) from site_page_analyses a
    where a.workspace_id = ${crawl.workspace_id} and a.crawl_id = ${crawl.id}`);
  await read(sql`
    select count(*) from site_url_observations o
    where o.crawl_id = (
      select c.id from site_crawls c
      where c.workspace_id = ${crawl.workspace_id} and c.id = ${crawl.id}
    )`);
}
