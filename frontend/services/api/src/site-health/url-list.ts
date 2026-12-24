import type { crawlUrlListSchema } from '@citeladder/contracts/site-health';
import { sql } from 'kysely';
import { z } from 'zod';

import type { Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import { countDisclosure, inventoryCrawlIds, type Crawl } from './reads/crawl.ts';
import type { ListedUrl } from './sitemap-walk.ts';

type FactsCrawl = Pick<Crawl, 'site_facts'>;

export const URL_LIST_REMOVAL = 'url_list_removal';
export const REMOVAL = {
  scanning: 'scanning',
  removing: 'removing',
  removed: 'removed',
  unchanged: 'unchanged',
} as const;

const cappedFactsSchema = z.object({
  found: z.number().int(),
  found_by_kind: z.record(z.string(), z.number().int()),
});
type CappedFacts = z.infer<typeof cappedFactsSchema>;

export function cappedUrlList(crawl: FactsCrawl): CappedFacts | null {
  const parsed = cappedFactsSchema.safeParse(record(crawl.site_facts).url_list);
  return parsed.success ? parsed.data : null;
}

async function showsRemovedRows(db: Database, crawl: Crawl) {
  const lineage = inventoryCrawlIds(crawl);
  const marker = sql`site_facts->${URL_LIST_REMOVAL}::text`;
  const removed = await db
    .selectFrom('site_crawls')
    .select(sql<string>`${marker}->>'superseded_by'`.as('superseded_by'))
    .where('workspace_id', '=', crawl.workspace_id)
    .where('project_id', '=', crawl.project_id)
    .where('id', 'in', lineage)
    .where(sql<string>`${marker}->>'state'`, 'in', [REMOVAL.removing, REMOVAL.removed])
    .execute();
  return removed.some((row) => !lineage.includes(row.superseded_by));
}

export async function crawlUrlList(
  db: Database,
  crawl: Crawl,
): Promise<z.infer<typeof crawlUrlListSchema>> {
  const kept = crawl.admitted_url_count;
  const capped = cappedUrlList(crawl);
  const found = capped && (countDisclosure(crawl) ? capped.found : null);
  if (await showsRemovedRows(db, crawl)) return { kind: 'removed', found: capped ? found : kept };
  return capped ? { kind: 'capped', found, kept } : { kind: 'kept' };
}

export function withFoundByKind(crawl: FactsCrawl, stored: Map<string, number>) {
  const counts = new Map(stored);
  for (const [kind, found] of Object.entries(cappedUrlList(crawl)?.found_by_kind ?? {}))
    counts.set(kind, Math.max(found, counts.get(kind) ?? 0));
  return counts;
}

export function storedUrlLimit(crawl: Pick<Crawl, 'configuration'>) {
  const limit = record(crawl.configuration).stored_url_limit;
  return typeof limit === 'number' ? limit : null;
}

export async function urlsWithinLimit(
  db: Database,
  crawl: Crawl,
  { listed, limit }: { listed: ListedUrl[]; limit: number },
) {
  const rows = await db
    .selectFrom('site_url_observations as o')
    .innerJoin('site_urls as u', (join) =>
      join.onRef('u.id', '=', 'o.site_url_id').onRef('u.workspace_id', '=', 'o.workspace_id'),
    )
    .select('u.url_hash')
    .where('o.workspace_id', '=', crawl.workspace_id)
    .where('o.project_id', '=', crawl.project_id)
    .where('o.crawl_id', '=', crawl.id)
    .execute();
  const stored = new Set(rows.map((row) => row.url_hash));
  let room = Math.max(0, limit - stored.size);
  return listed.filter(({ item }) => stored.has(item.hash) || room-- > 0);
}

export function cappedListFacts(listed: ListedUrl[], found: number): CappedFacts {
  const byKind = new Map<string, number>();
  for (const { item } of listed) byKind.set(item.valueKind, (byKind.get(item.valueKind) ?? 0) + 1);
  return { found, found_by_kind: Object.fromEntries(byKind) };
}
