import { sql } from 'kysely';
import { policy } from '../config.ts';
import { resolveSettingSpec, type SettingSource } from '../config/settings.ts';
import type { Database } from '../db/database.ts';
import { jsonbText, record } from '../db/json.ts';
import type { SiteTask } from '../queue/task-queue.ts';
import { robotsPolicy } from '../web-evidence/acquisition.ts';
import { crawlerPoliciesAsync } from './analysis/off-thread.ts';
import { crawlerRootFacts, unknownSample } from './crawler-policy.ts';
import {
  candidateObservation,
  enqueueCrawlTasks,
  insertObservations,
  insertSitemapEntries,
  upsertSiteUrls,
} from './admission-writes.ts';
import { probeHttpOrigin } from './http-origin.ts';
import type { SetupLimits } from './runtime.ts';
import { insertRobotsSnapshot } from './robots-snapshots.ts';
import { admitSample, analyzeSeed, lockRuntime } from './frontier.ts';
import { mapListing } from './map-discovery.ts';
import { logFetchFailure, walkSitemaps, type ListedUrl, type ListEnd } from './sitemap-walk.ts';
import { joinInFillOrder, listedFillOrder, trackingEnded } from './tracked-set.ts';
import {
  Abandoned,
  commitTask,
  loadScope,
  prepareTask,
  settleTask,
  type Crawl,
  type SiteTaskContext,
} from './site-task.ts';
import { cappedListFacts, storedUrlLimit, urlsWithinLimit } from './url-list.ts';
import { widen } from '../widen.ts';

const crawlPolicy = policy.site_health.crawl;
const INVENTORY_CHUNK = 1000;

export function setupSettings(env: SettingSource = process.env) {
  const spec = policy.site_health.settings;
  const number = (name: keyof typeof spec) => Number(resolveSettingSpec(spec[name], env));
  return {
    policySampleSize: number('robots_policy_sample_size'),
    snapshotBytes: number('robots_snapshot_max_bytes'),
    llmsBytes: number('llms_txt_max_decoded_bytes'),
    concurrency: Math.max(1, number('sitemap_fetch_concurrency')),
    maxDocuments: number('max_sitemap_documents'),
    maxSiteUrls: number('max_sitemap_urls'),
    maxRetainedBytes: number('max_sitemap_retained_bytes'),
    maxUrlSources: number('max_sitemap_url_sources'),
    walkSeconds: number('sitemap_walk_seconds'),
    handsOver: false,
    maxDiscovery: number('max_discovery_urls'),
    sampleCap: number('sample_discovery_url_cap'),
    sitemap: {
      maxDecodedBytes: number('max_sitemap_decoded_bytes'),
      maxUrls: number('max_sitemap_document_urls'),
      maxIndexDepth: number('max_sitemap_index_depth'),
      maxUrlChars: crawlPolicy.max_url_chars,
    },
  };
}
type Settings = ReturnType<typeof setupSettings>;

function withinLimits(settings: Settings, limits: SetupLimits | null): Settings {
  if (!limits) return settings;
  const { maxDecodedBytes } = settings.sitemap;
  return {
    ...settings,
    handsOver: true,
    concurrency: Math.min(settings.concurrency, limits.concurrency),
    maxDocuments: Math.min(settings.maxDocuments, limits.maxDocuments),
    maxSiteUrls: Math.min(settings.maxSiteUrls, limits.maxSiteUrls),
    sitemap: {
      ...settings.sitemap,
      maxDecodedBytes: Math.min(maxDecodedBytes, limits.maxDecodedBytes),
    },
  };
}

type Robots = Awaited<ReturnType<SiteTaskContext['fetcher']['acquirer']['robots']>>;

function robotsStatus(robots: Robots | null) {
  if (robots?.body != null) return crawlPolicy.robots_statuses.fetched;
  if (robots?.restricted) return crawlPolicy.robots_statuses.access_blocked;
  if (!robots?.readable) return crawlPolicy.robots_statuses.fetch_failed;
  return crawlPolicy.robots_statuses.not_found;
}

async function wellKnown(ctx: SiteTaskContext, url: string, settings: Settings) {
  const fetch = ctx.fetcher.settings.acquisition;
  const startedAt = performance.now();
  try {
    return await ctx.fetcher.acquirer.fetch(url, {
      signal: ctx.signal,
      maxBytes: settings.llmsBytes,
      maxDecodedBytes: settings.llmsBytes,
      timeoutSeconds: fetch.timeout,
      redirects: fetch.redirects,
      contentTypes: ['*'],
    });
  } catch (error) {
    logFetchFailure(ctx, 'llms_txt', error, startedAt);
    return null;
  }
}

async function siteEvidence(
  ctx: SiteTaskContext,
  origin: string,
  walks: boolean,
  settings: Settings,
) {
  const robots = origin ? await ctx.fetcher.acquirer.robots(origin, ctx.signal) : null;
  const observedAt = new Date().toISOString();
  const llmsUrl = origin ? `${origin}${crawlPolicy.llms_path}` : '';
  const llms = {
    fetched: false,
    url: llmsUrl,
    status_code: widen<number | null>(null),
    present: false,
  };
  const fetchesLlms = walks && llmsUrl !== '' && robots?.permits(llmsUrl) !== false;
  const [page, httpOrigin] = await Promise.all([
    fetchesLlms ? wellKnown(ctx, llmsUrl, settings) : null,
    probeHttpOrigin(ctx, origin),
  ]);
  if (page) {
    llms.fetched = true;
    llms.status_code = page.status;
    llms.present =
      page.status >= 200 && page.status < 300 && page.body.toString('utf8').trim() !== '';
  }
  return {
    body: robots?.body ?? null,
    facts: {
      robots: {
        observed_at: observedAt,
        fetched: robots?.body != null,
        status: robotsStatus(robots),
        url: origin ? `${origin}${crawlPolicy.robots_path}` : '',
        status_code: robots?.status || null,
        catalog_version: policy.crawlers.catalog_version,
        robots_snapshot_id: widen<string | null>(null),
        bots: crawlerRootFacts(robots ?? robotsPolicy(origin, 0, ''), origin),
        sitemaps: (robots?.sitemaps ?? []).slice(0, crawlPolicy.max_declared_sitemaps),
      },
      llms_txt: llms,
      http_origin: httpOrigin,
      sitemap: { fetched: false, file_count: 0, pending: true },
    },
  };
}
type SiteFacts = Record<string, unknown>;
type Listing = { listed: ListedUrl[]; discovered?: number; facts: SiteFacts };
type Runtime = Awaited<ReturnType<typeof lockRuntime>>;

async function observedIds(trx: Database, crawl: Crawl, hashes: string[]) {
  const { rows } = await sql<{ url_hash: string; id: string }>`
    select u.url_hash, u.id
    from unnest(${hashes}::text[]) as h(url_hash)
    cross join lateral (
      select s.id, s.url_hash from site_urls s
      where s.project_id = ${crawl.project_id} and s.url_hash = h.url_hash
        and s.workspace_id = ${crawl.workspace_id}
      limit 1
    ) u
    cross join lateral (
      select 1 from site_url_observations o
      where o.crawl_id = ${crawl.id} and o.site_url_id = u.id
        and o.workspace_id = ${crawl.workspace_id}
      limit 1
    ) o`.execute(trx);
  return new Map(rows.map((row) => [row.url_hash, row.id]));
}

async function writeInventory(trx: Database, crawl: Crawl, chunk: ListedUrl[]) {
  const ids = await observedIds(
    trx,
    crawl,
    chunk.map(({ item }) => item.hash),
  );
  const fresh = chunk.filter(({ item }) => !ids.has(item.hash)).map(({ item }) => item);
  for (const [hash, id] of await upsertSiteUrls(trx, crawl, fresh)) ids.set(hash, id);
  const added = await insertObservations(
    trx,
    crawl,
    fresh.map((item) => candidateObservation(ids.get(item.hash)!, item, null)),
  );
  if (added > 0)
    await trx
      .updateTable('site_crawls')
      .set((eb) => ({
        admitted_url_count: eb('admitted_url_count', '+', added),
        updated_at: new Date(),
      }))
      .where('id', '=', crawl.id)
      .where('workspace_id', '=', crawl.workspace_id)
      .execute();
  await insertSitemapEntries(
    trx,
    crawl,
    chunk
      .filter(({ item }) => item.sourceKind === 'sitemap')
      .map(({ item, lastmod, declaredKind }) => ({
        siteUrlId: ids.get(item.hash)!,
        listedUrl: item.url,
        lastmod,
        declaredKind,
      })),
  );
}

async function saveInventory(ctx: SiteTaskContext, claimed: SiteTask, listed: ListedUrl[]) {
  for (let offset = 0; offset < listed.length; offset += INVENTORY_CHUNK) {
    const chunk = listed.slice(offset, offset + INVENTORY_CHUNK);
    // NOSONAR
    const committed = await commitTask(ctx, claimed, async (trx, lock) => {
      const { crawl } = await lock();
      if (crawl.discovery_status === 'pending') await writeInventory(trx, crawl, chunk);
    });
    if (!committed) return false;
  }
  return true;
}

async function listToStore(input: WalkInput, listing: Listing, untracked: ListedUrl[]) {
  const limit = storedUrlLimit(input.crawl);
  if (limit === null) return { stored: untracked, listing };
  const stored = await urlsWithinLimit(input.ctx.db, input.crawl, { listed: untracked, limit });
  if (stored.length === untracked.length) return { stored, listing };
  const found = listing.discovered ?? listing.listed.length;
  const url_list = cappedListFacts(listing.listed, found);
  return { stored, listing: { ...listing, facts: { ...listing.facts, url_list } } };
}

async function trackListedPages(ctx: SiteTaskContext, claimed: SiteTask, listed: ListedUrl[]) {
  const byHash = new Map(listed.map((entry) => [entry.item.hash, entry]));
  const tracked = new Set<string>();
  const ordered = await listedFillOrder(
    listed.map(({ item }) => item),
    ctx.signal,
  );
  for (let offset = 0; offset < ordered.length; offset += INVENTORY_CHUNK) {
    const window = ordered.slice(offset, offset + INVENTORY_CHUNK);
    let full = false;
    // NOSONAR
    const committed = await commitTask(ctx, claimed, async (trx, lock) => {
      await lockRuntime(trx, claimed.workspace_id);
      const { crawl: locked } = await lock();
      if (locked.discovery_status !== 'pending') {
        full = true;
        return;
      }
      const joined = await joinInFillOrder(trx, locked, window);
      for (const { item } of joined) tracked.add(item.hash);
      await writeInventory(
        trx,
        locked,
        joined.flatMap(({ item }) => byHash.get(item.hash) ?? []),
      );
      await enqueueCrawlTasks(
        trx,
        locked,
        joined.map(({ item, siteUrlId }) => analyzeSeed(siteUrlId, item)),
        'admit',
      );
      full = await trackingEnded(trx, locked);
    });
    if (!committed) return null;
    if (full) break;
  }
  return tracked;
}

type Discovery = { discovered?: number; discoveryStatus?: 'completed' | 'sample_completed' };

async function discover(
  trx: Database,
  crawl: Crawl,
  { listing, runtime }: { listing: Listing; runtime: Runtime },
): Promise<Discovery> {
  if (!crawl.sample_mode)
    return crawl.discovery_status === 'pending'
      ? { discovered: listing.discovered, discoveryStatus: 'completed' }
      : {};
  if (crawl.discovery_status !== 'running') return {};
  if (!listing.listed.length)
    return { discovered: listing.discovered, discoveryStatus: 'completed' };
  const admission = await admitSample(
    trx,
    crawl,
    listing.listed.map(({ item }) => item),
    runtime,
  );
  return {
    discovered: listing.discovered,
    discoveryStatus: admission.sampleCapped ? 'sample_completed' : 'completed',
  };
}

async function policySample(
  db: Database,
  crawl: Crawl,
  origin: string,
  urls: string[],
  size: number,
) {
  const sample = new Set([`${origin}/`]);
  const add = (values: Iterable<string>) => {
    for (const url of values) {
      if (sample.size >= size) return;
      if (URL.parse(url)?.origin === origin) sample.add(url);
    }
  };
  add(urls);
  if (sample.size < size) {
    const discovered = await db
      .selectFrom('site_url_observations')
      .select('final_url')
      .where('workspace_id', '=', crawl.workspace_id)
      .where('crawl_id', '=', crawl.id)
      .orderBy('created_at')
      .orderBy('id')
      .limit(size)
      .execute();
    add(discovered.map((row) => row.final_url));
  }
  return [...sample].slice(0, size);
}

async function sampledRobots(
  ctx: SiteTaskContext,
  claimed: SiteTask,
  { robots, urls, size }: { robots: SiteFacts; urls: string[]; size: number },
) {
  const scope = await loadScope(ctx.db, claimed);
  if (!scope) return null;
  const { crawl } = scope;
  const snapshot = crawl.robots_snapshot_id
    ? await ctx.db
        .selectFrom('robots_snapshots')
        .select(['body', 'truncated'])
        .where('workspace_id', '=', crawl.workspace_id)
        .where('project_id', '=', crawl.project_id)
        .where('id', '=', crawl.robots_snapshot_id)
        .executeTakeFirst()
    : undefined;
  const origin = new URL(crawl.root_url).origin;
  const policies = await crawlerPoliciesAsync({
    origin,
    status: Number(robots.status_code ?? 0),
    body: snapshot?.body ?? '',
    truncated: snapshot?.truncated ?? false,
    urls: await policySample(ctx.db, crawl, origin, urls, size),
  });
  const bots = (Array.isArray(robots.bots) ? robots.bots.map(record) : []).map((bot) => ({
    ...bot,
    ...(policies[String(bot.bot_id)] ?? unknownSample),
  }));
  return { ...robots, bots };
}

async function persist(
  ctx: SiteTaskContext,
  claimed: SiteTask,
  listing: Listing,
  settings: Settings,
) {
  const { facts } = listing;
  const urls = listing.listed.map(({ item }) => item.url);
  const robots = await sampledRobots(ctx, claimed, {
    robots: record(facts.robots),
    urls,
    size: settings.policySampleSize,
  });
  if (!robots) return;
  await commitTask(ctx, claimed, async (trx, lock) => {
    const live = await loadScope(trx, claimed);
    if (live?.task.lease_owner !== ctx.owner) throw new Abandoned();
    const { crawl } = live;
    const runtime = await lockRuntime(trx, crawl.workspace_id);
    const discovery = await discover(trx, crawl, { listing, runtime });
    const locked = await lock();
    const { pending: _pending, ...sitemap } = record(facts.sitemap);
    await trx
      .updateTable('site_crawls')
      .set((eb) => ({
        site_facts: jsonbText({ ...facts, sitemap, robots }),
        admitted_url_count:
          discovery.discovered === undefined
            ? eb.ref('admitted_url_count')
            : sql<number>`greatest(${eb.ref('admitted_url_count')}, (select count(*)::int
              from site_url_observations where workspace_id = ${locked.crawl.workspace_id}
              and crawl_id = ${locked.crawl.id}))`,
        ...(discovery.discovered === undefined
          ? {}
          : { discovered_url_count: discovery.discovered }),
        ...(discovery.discoveryStatus &&
        ['pending', 'running'].includes(locked.crawl.discovery_status)
          ? { discovery_status: discovery.discoveryStatus }
          : {}),
        updated_at: new Date(),
      }))
      .where('id', '=', locked.crawl.id)
      .where('workspace_id', '=', locked.crawl.workspace_id)
      .execute();
    await settleTask(trx, ctx, locked.task, { kind: 'succeeded', artifactId: null });
  });
}

export async function runSiteSetup(
  ctx: SiteTaskContext,
  claimed: SiteTask,
  configured = setupSettings(),
) {
  const settings = withinLimits(configured, ctx.settings.setupLimits);
  const scope = await prepareTask(ctx, claimed);
  if (!scope) return;
  const { crawl, task } = scope;
  const published = crawl.site_facts === null ? null : record(crawl.site_facts);
  const resuming = record(published?.sitemap).pending === true;
  if (published && !resuming) {
    await commitTask(ctx, claimed, async (trx, lock) => {
      const held = await lock();
      await settleTask(trx, ctx, held.task, { kind: 'succeeded', artifactId: null });
    });
    return;
  }
  const origin = URL.parse(task.requested_url)?.origin ?? '';
  const walks = Boolean(origin) && !crawl.sample_mode;
  let facts: SiteFacts;
  if (published) facts = published;
  else {
    const observed = await siteEvidence(ctx, origin, walks, settings);
    facts = observed.facts;
    const evidence = facts;
    const committed = await commitTask(ctx, claimed, async (trx, lock) => {
      const { crawl: locked } = await lock();
      const snapshot =
        origin && observed.body !== null
          ? await insertRobotsSnapshot(
              trx,
              locked,
              origin,
              observed.body,
              observed.facts.robots.status_code,
              settings.snapshotBytes,
            )
          : null;
      observed.facts.robots.robots_snapshot_id = snapshot?.id ?? null;
      await trx
        .updateTable('site_crawls')
        .set({
          site_facts: jsonbText(evidence),
          robots_snapshot_id: snapshot?.id ?? null,
          robots_observed_at: new Date(observed.facts.robots.observed_at),
          updated_at: new Date(),
        })
        .where('id', '=', locked.id)
        .where('workspace_id', '=', locked.workspace_id)
        .execute();
    });
    if (!committed) return;
  }
  if (walks) return walkThenPersist({ ctx, claimed, crawl, origin, facts, settings });
  if (origin && crawl.sample_mode) {
    const site = { origin, limit: settings.sampleCap, sitemap: 'skip' as const };
    const map = await mapListing(ctx, crawl, site);
    const listing = { listed: map.listed, discovered: map.listed.length };
    return persist(ctx, claimed, { ...listing, facts: { ...facts, url_map: map.facts } }, settings);
  }
  await persist(ctx, claimed, { listed: [], facts }, settings);
}

type WalkInput = {
  ctx: SiteTaskContext;
  claimed: SiteTask;
  crawl: Crawl;
  origin: string;
  facts: SiteFacts;
  settings: Settings;
};

async function walkThenPersist(input: WalkInput) {
  const listing = await fullListing(input);
  const { listed } = listing;
  const tracked = listed.length
    ? await trackListedPages(input.ctx, input.claimed, listed)
    : new Set<string>();
  if (!tracked) return;
  const untracked = listed.filter(({ item }) => !tracked.has(item.hash));
  const kept = await listToStore(input, listing, untracked);
  if (
    input.crawl.discovery_status === 'pending' &&
    !(await saveInventory(input.ctx, input.claimed, kept.stored))
  )
    return;
  await persist(input.ctx, input.claimed, kept.listing, input.settings);
}

const COMPLETE_LIST: Record<ListEnd, 'sitemap' | 'address_limit' | null> = {
  read_in_full: 'sitemap',
  address_limit: 'address_limit',
  no_sitemap: null,
  cut_short: null,
};

function knownSeeds(facts: SiteFacts) {
  const { status, sitemaps } = record(facts.robots);
  const { fetched, not_found: missing } = crawlPolicy.robots_statuses;
  const declared = Array.isArray(sitemaps) ? sitemaps.length : 0;
  return (status === fetched || status === missing) && declared < crawlPolicy.max_declared_sitemaps;
}

const wholeMap = ({ listed, facts }: Awaited<ReturnType<typeof mapListing>>) =>
  facts.state === 'mapped' && !facts.partial && listed.length > 0;

async function fullListing(input: WalkInput): Promise<Listing> {
  const { ctx, crawl, origin, settings } = input;
  const declared = record(input.facts.robots).sitemaps;
  const seeds =
    Array.isArray(declared) && declared.length
      ? declared.filter((url): url is string => typeof url === 'string')
      : crawlPolicy.sitemap_default_paths.map((path) => `${origin}${path}`);
  const walk = await walkSitemaps(ctx, crawl, seeds, settings);
  const facts: SiteFacts = {
    ...input.facts,
    sitemap: {
      fetched: walk.fileCount > 0,
      file_count: walk.fileCount,
      discovered_count: walk.discovered,
      discovered_complete: walk.complete,
      limit_reached: walk.limitReached,
      unread_count: walk.unread,
      invalid_count: walk.invalidCount,
      invalid_documents: walk.invalid,
    },
  };
  if (crawl.discovery_status !== 'pending')
    return { listed: walk.listed, discovered: walk.discovered, facts };
  const asked = knownSeeds(input.facts);
  if (walk.listed.length && !walk.unread) {
    const complete_list = asked ? COMPLETE_LIST[walk.listEnd] : null;
    return {
      listed: walk.listed,
      discovered: walk.discovered,
      facts: { ...facts, complete_list },
    };
  }
  const map = await mapListing(ctx, crawl, {
    origin,
    limit: settings.maxDiscovery,
    sitemap: walk.unread ? 'only' : 'skip',
    known: new Set(walk.listed.map(({ item }) => item.hash)),
  });
  return {
    listed: [...walk.listed, ...map.listed],
    discovered: walk.discovered + map.listed.length,
    facts: {
      ...facts,
      url_map: map.facts,
      complete_list: asked && walk.listEnd === 'no_sitemap' && wholeMap(map) ? 'map' : null,
    },
  };
}
