import type { Database } from '../src/db/database.ts';
import { policy } from '../src/config.ts';
import { insertObservations, upsertSiteUrls } from '../src/site-health/admission-writes.ts';
import { candidate } from '../src/site-health/frontier.ts';
import { classifyUrlAdmission } from '../src/site-health/url-admission.ts';
import { pruneSupersededUrlLists } from '../src/site-health/url-list-prune.ts';
import { acquisitionHarness, url } from './site-health-acquisition-support.ts';
import type { SiteFixtures, SiteSeed } from './site-health-fixtures.ts';

const HOUR = 3_600_000;
export const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR);
const COMPLETE = {
  complete_list: 'sitemap',
  sitemap: {
    fetched: true,
    file_count: 1,
    discovered_count: 3,
    discovered_complete: true,
    limit_reached: false,
    unread_count: 0,
  },
};
const settings = {
  batch: 2,
  batches: 50,
  budgetSeconds: 30,
  graceSeconds: 3600,
  idleSeconds: 0,
  cancelledWindowSeconds: 86_400,
};

export function crawlAt(hoursAgo: number, facts: Record<string, unknown> = {}) {
  return {
    created_at: at(hoursAgo),
    completed_at: at(hoursAgo),
    discovered_url_count: 3,
    admitted_url_count: 3,
    site_facts: JSON.stringify({ ...COMPLETE, ...facts }),
  };
}

export type Listed = { path: string; kind?: string; source?: 'sitemap' | 'map' };

export function urlListHarness(db: Database, fixtures: SiteFixtures) {
  const setup = acquisitionHarness(db, fixtures);

  async function list(seed: SiteSeed, rows: readonly Listed[]) {
    const crawl = await setup.crawlRow(seed);
    const items = rows.map(({ path, kind = 'page', source = 'sitemap' }) => {
      const admission = { ...classifyUrlAdmission(url(path)), valueKind: kind };
      return candidate(admission, { url: url(path), hash: admission.hash, sourceKind: source });
    });
    const ids = await upsertSiteUrls(db, crawl, items);
    const urls = items.map((item) => ({ item, id: ids.get(item.hash)! }));
    await insertObservations(
      db,
      crawl,
      urls.map(({ item, id }) => ({
        siteUrlId: id,
        sourceKind: item.sourceKind,
        valueKind: item.valueKind,
        valuePriority: 0,
        observedUrl: item.url,
        finalUrl: item.url,
        artifactId: null,
        statusCode: null,
        contentType: '',
        title: '',
      })),
    );
    for (const { item, id } of urls)
      if (item.sourceKind === 'sitemap')
        await fixtures.sitemapEntry(seed, { siteUrlId: id, url: item.url }); // NOSONAR
    return new Map(urls.map(({ item, id }) => [item.url, id]));
  }

  async function firstCrawl(paths: readonly string[], facts: Record<string, unknown> = {}) {
    const seed = await fixtures.crawl();
    await db
      .updateTable('site_crawls')
      .set(crawlAt(20, facts))
      .where('id', '=', seed.crawlId)
      .execute();
    await list(
      seed,
      paths.map((path) => ({ path })),
    );
    return seed;
  }

  async function laterCrawl(
    seed: SiteSeed,
    rows: readonly (string | Listed)[],
    values: Parameters<SiteFixtures['sibling']>[1] = {},
  ): Promise<SiteSeed> {
    const previous = await setup.crawlRow(seed);
    const key = policy.site_health.reads.inventory_source_crawl_ids_key;
    const inherited = (previous.configuration as Record<string, string[]> | null)?.[key] ?? [];
    const crawlId = await fixtures.sibling(seed, {
      configuration: JSON.stringify({ [key]: [seed.crawlId, ...inherited] }),
      ...crawlAt(10),
      ...values,
    });
    const later = { ...seed, crawlId };
    await list(
      later,
      rows.map((row) => (typeof row === 'string' ? { path: row } : row)),
    );
    return later;
  }

  const observed = async (seed: SiteSeed) =>
    (await setup.observations(seed)).map((row) => new URL(row.observed_url).pathname);
  const entries = async (seed: SiteSeed) =>
    (await setup.entries(seed)).map((row) => new URL(row.listed_url).pathname);
  const prune = (
    seed: SiteSeed,
    options: Partial<typeof settings> = {},
    canContinue?: () => boolean,
  ) =>
    pruneSupersededUrlLists(db, {
      settings: { ...settings, ...options },
      workspaceId: seed.workspaceId,
      canContinue,
    });
  return { setup, list, firstCrawl, laterCrawl, observed, entries, prune };
}
