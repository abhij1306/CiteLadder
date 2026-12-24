import { policy } from '../config.ts';
import { forEachYielding } from '../event-loop.ts';
import { failureFacts, getLogger } from '../logging.ts';
import { abortable, FetchError } from '../safe-fetch.ts';
import {
  SitemapCollector,
  SitemapParseError,
  SitemapTooLargeError,
  sitemapRef,
  type ListedPage,
  type SitemapDocument,
  type SitemapLimits,
} from '../web-evidence/sitemaps.ts';
import { InterpretationTimeoutError, parseSitemapAsync } from './analysis/off-thread.ts';
import { candidate, crawlScope, type Candidate } from './frontier.ts';
import { SetupHandedOverError, type Crawl, type SiteTaskContext } from './site-task.ts';
import { trackedOrder } from './tracked-set.ts';
import {
  classifyUrlAdmission,
  declaredKindReader,
  listedAdmission,
  type Scope,
} from './url-admission.ts';

const crawlPolicy = policy.site_health.crawl;
const { evidence_urls: evidenceUrls, signal_detail_chars: evidenceChars } =
  policy.site_health.page_analysis.facts.limits;
const logger = getLogger('site_health.setup');

export type WalkSettings = {
  concurrency: number;
  maxDocuments: number;
  maxSiteUrls: number;
  maxRetainedBytes: number;
  maxUrlSources: number;
  walkSeconds: number;
  handsOver: boolean;
  sitemap: SitemapLimits;
};

export function logFetchFailure(
  ctx: Pick<SiteTaskContext, 'signal'>,
  phase: string,
  error: unknown,
  startedAt: number,
) {
  if (ctx.signal.aborted) return;
  logger.warning('site_health_document_fetch_failed', {
    phase,
    ...failureFacts(error),
    elapsed_ms: Math.round(performance.now() - startedAt),
  });
}

const TOO_LARGE = 'response_too_large';
const MISSING = new Set([404, 410]);
const unavailableStatus = (status: number) => status === 408 || status === 429 || status >= 500;

type Unanswered = {
  kind: 'absent' | 'unread';
  status: number | null;
  invalid?: string;
};
type SitemapRead =
  | { kind: 'page'; page: Awaited<ReturnType<SiteTaskContext['fetcher']['acquirer']['fetch']>> }
  | Unanswered;

async function sitemapDocument(
  ctx: SiteTaskContext,
  url: string,
  settings: WalkSettings,
): Promise<SitemapRead> {
  const fetch = ctx.fetcher.settings.acquisition;
  const startedAt = performance.now();
  try {
    const page = await ctx.fetcher.acquirer.fetch(url, {
      signal: ctx.signal,
      maxBytes: settings.sitemap.maxDecodedBytes,
      maxDecodedBytes: settings.sitemap.maxDecodedBytes,
      timeoutSeconds: fetch.timeout,
      redirects: fetch.redirects,
      contentTypes: crawlPolicy.sitemap_content_types,
      admit: (hop) => {
        if (!classifyUrlAdmission(hop.href, { infrastructure: 'sitemap' }).accepted)
          throw new Error('sitemap URL rejected by admission policy');
      },
    });
    if (page.status >= 200 && page.status < 300) return { kind: 'page', page };
    return { kind: unavailableStatus(page.status) ? 'unread' : 'absent', status: page.status };
  } catch (error) {
    if (settings.handsOver && error instanceof FetchError && error.code === TOO_LARGE)
      throw new SetupHandedOverError();
    logFetchFailure(ctx, 'sitemap', error, startedAt);
    const refused = error instanceof FetchError ? error.status : null;
    const absent = refused !== null && !unavailableStatus(refused);
    return { kind: absent ? 'absent' : 'unread', status: refused };
  }
}

type SitemapAnswer = { kind: 'parsed'; document: SitemapDocument } | Unanswered;

async function readSitemap(
  ctx: SiteTaskContext,
  url: string,
  settings: WalkSettings,
): Promise<SitemapAnswer> {
  const read = await sitemapDocument(ctx, url, settings);
  if (read.kind !== 'page') return read;
  const { body, contentType, status } = read.page;
  try {
    return {
      kind: 'parsed',
      document: await parseSitemapAsync(body, contentType, settings.sitemap),
    };
  } catch (error) {
    if (error instanceof SitemapTooLargeError) {
      if (settings.handsOver) throw new SetupHandedOverError();
      return { kind: 'unread', status };
    }
    if (error instanceof SitemapParseError)
      return { kind: 'absent', status, invalid: error.message.slice(0, evidenceChars) };
    if (error instanceof InterpretationTimeoutError) return { kind: 'unread', status };
    throw error;
  }
}

export async function walkSitemaps(
  ctx: SiteTaskContext,
  crawl: Crawl,
  seeds: string[],
  settings: WalkSettings,
) {
  const scope = crawlScope(crawl);
  const refs = seeds.flatMap((seed) =>
    seed.length <= crawlPolicy.max_url_chars ? (sitemapRef(seed) ?? []) : [],
  );
  const queued = new Set(refs);
  const walk: Walk = {
    crawlId: crawl.id,
    collector: new SitemapCollector({
      limits: settings.sitemap,
      maxSiteUrls: settings.maxSiteUrls,
      maxRetainedBytes: settings.maxRetainedBytes,
      maxUrlSources: settings.maxUrlSources,
      seeds: queued,
      maxReferences: settings.maxDocuments,
      follows: (ref) => classifyUrlAdmission(ref, { ...scope, infrastructure: 'sitemap' }).accepted,
    }),
    files: 0,
    queued,
    queue: [],
    unread: 0,
    seedsUnanswered: 0,
    seedsRefused: seeds.length - refs.length,
    timedOut: false,
    invalid: [],
    refetched: false,
    namedBy: new Map(),
  };
  walk.queue = [...walk.queued].map((url): Entry => ({ url, depth: 0, source: { kind: 'seed' } }));
  await readPool(ctx, walk, settings);
  const limitReached = walk.queue.length > 0 || walk.collector.truncated;
  if (limitReached && settings.handsOver) throw new SetupHandedOverError();
  const complete = !limitReached && !walk.unread && walk.files > 0;
  const { atUrlLimit } = walk.collector;
  const admitted = await admittedUrls(walk.collector, crawlScope(crawl), ctx.signal);
  return {
    fileCount: walk.files,
    complete,
    listEnd: listEnd(walk, {
      listed: admitted.discovered,
      atLimit: atUrlLimit && admitted.discovered >= settings.maxSiteUrls,
    }),
    limitReached,
    unread: walk.unread,
    invalidCount: walk.invalid.length,
    invalid: walk.invalid.slice(0, evidenceUrls),
    ...admitted,
  };
}

export type ListEnd = 'read_in_full' | 'address_limit' | 'no_sitemap' | 'cut_short';

const doubtful = (walk: Walk) =>
  walk.unread > 0 || walk.seedsRefused > 0 || walk.timedOut || walk.collector.cutOtherwise;

function listEnd(walk: Walk, found: { listed: number; atLimit: boolean }): ListEnd {
  if (doubtful(walk)) return 'cut_short';
  const stopped = walk.queue.length > 0 || walk.collector.truncated;
  if (!walk.files && !stopped) return 'no_sitemap';
  if (walk.seedsUnanswered || !found.listed) return 'cut_short';
  if (!stopped) return 'read_in_full';
  return found.atLimit ? 'address_limit' : 'cut_short';
}

type Read = { entry: Entry; answer: Promise<SitemapAnswer>; done: boolean };

async function readPool(ctx: SiteTaskContext, walk: Walk, settings: WalkSettings) {
  const deadline = AbortSignal.timeout(settings.walkSeconds * 1000);
  const walkCtx = { ...ctx, signal: AbortSignal.any([ctx.signal, deadline]) };
  const reads: Read[] = [];
  const window = settings.concurrency * 2;
  let attempted = 0;
  const fetching = () => reads.filter((read) => !read.done);
  const start = (entry: Entry) => {
    const read: Read = { entry, answer: readSitemap(walkCtx, entry.url, settings), done: false };
    const settle = () => {
      read.done = true;
    };
    read.answer.then(settle, settle);
    reads.push(read);
  };
  for (;;) {
    const room = !walk.collector.full
      ? Math.min(
          settings.concurrency - fetching().length,
          window - reads.length,
          settings.maxDocuments - attempted,
        )
      : 0;
    for (const entry of walk.queue.splice(0, Math.max(0, room))) {
      attempted++;
      start(entry);
    }
    const head = reads[0];
    if (!head) return;
    if (head.done) {
      reads.shift();
      if (!walk.collector.full) collect(walk, head.entry, await head.answer);
      else walk.queue.push(head.entry);
      continue;
    }
    await /* NOSONAR */ abortable(
      Promise.race(fetching().map((read) => read.answer)),
      walkCtx.signal,
    ).catch((error: unknown) => {
      if (!deadline.aborted) throw error;
    });
    ctx.signal.throwIfAborted();
    if (deadline.aborted) {
      walk.queue.push(...reads.map((read) => read.entry));
      walk.timedOut = true;
      return;
    }
  }
}

type IndexRead = {
  url: string;
  depth: number;
  pending: number;
  answered: boolean;
  unread: string[];
};
const indexRead = (url: string, depth: number): IndexRead => ({
  url,
  depth,
  pending: 0,
  answered: false,
  unread: [],
});
type Source =
  | { kind: 'seed' }
  | { kind: 'child'; index: IndexRead }
  | { kind: 'refetch'; index: IndexRead };
type Entry = { url: string; depth: number; source: Source };

type Walk = {
  crawlId: string;
  collector: SitemapCollector;
  files: number;
  queued: Set<string>;
  queue: Entry[];
  unread: number;
  seedsUnanswered: number;
  seedsRefused: number;
  timedOut: boolean;
  invalid: { url: string; reason: string }[];
  refetched: boolean;
  namedBy: Map<string, number>;
};

const refetchPolicy = crawlPolicy.sitemap_index_refetch;

const cacheBusted = (url: string) =>
  `${url}${url.includes('?') ? '&' : '?'}${refetchPolicy.cache_bust_param}=${Date.now()}`;

function collect(walk: Walk, entry: Entry, read: SitemapAnswer) {
  const { url, depth, source } = entry;
  if (source.kind === 'refetch') return collectRefetch(walk, entry, source.index, read);
  if (read.kind !== 'parsed') {
    if (read.invalid) walk.invalid.push({ url, reason: read.invalid });
    if (read.kind === 'absent' && depth === 0) {
      walk.seedsUnanswered++;
      if (read.invalid || !MISSING.has(read.status ?? 0)) walk.seedsRefused++;
      return;
    }
    walk.unread++;
    logger.warning('site_health_sitemap_unread', {
      crawl_id: walk.crawlId,
      depth,
      answer: read.kind,
      status_code: read.status,
    });
    if (source.kind === 'child') childAnswered(walk, source.index, url, read.kind);
    return;
  }
  if (source.kind === 'child') childAnswered(walk, source.index, url, 'parsed');
  walk.files++;
  queueChildren(walk, indexRead(url, depth), read.document);
}

function queueChildren(walk: Walk, index: IndexRead, document: SitemapDocument) {
  const refs = walk.collector.add(index.url, document, index.depth);
  for (const ref of refs.filter((item) => !walk.queued.has(item))) {
    walk.queued.add(ref);
    index.pending++;
    walk.queue.push({ url: ref, depth: index.depth + 1, source: { kind: 'child', index } });
  }
  for (const ref of document.refs)
    if (walk.queued.has(ref)) walk.namedBy.set(ref, (walk.namedBy.get(ref) ?? 0) + 1);
}

function childAnswered(walk: Walk, index: IndexRead, url: string, answer: SitemapAnswer['kind']) {
  index.pending--;
  if (refetchPolicy.child_answers.includes(answer)) index.unread.push(url);
  else index.answered = true;
  if (index.pending > 0 || index.answered || walk.refetched) return;
  const refetch = cacheBusted(index.url);
  if (!classifyUrlAdmission(refetch, { infrastructure: 'sitemap' }).accepted) return;
  walk.refetched = true;
  walk.queue.push({ url: refetch, depth: index.depth, source: { kind: 'refetch', index } });
}

function collectRefetch(walk: Walk, entry: Entry, stale: IndexRead, read: SitemapAnswer) {
  logger.info('site_health_sitemap_index_refetched', {
    crawl_id: walk.crawlId,
    depth: entry.depth,
    answer: read.kind,
    status_code: read.kind === 'parsed' ? null : read.status,
  });
  if (read.kind !== 'parsed') return;
  const named = new Set(read.document.refs);
  for (const url of stale.unread.filter((child) => !named.has(child))) {
    const others = (walk.namedBy.get(url) ?? 1) - 1;
    walk.namedBy.set(url, others);
    if (!others) walk.unread--;
  }
  queueChildren(walk, indexRead(entry.url, entry.depth), read.document);
}

export type ListedUrl = { item: Candidate; lastmod: string | null; declaredKind: string | null };

type Found = { entry: ListedUrl; sources: readonly string[] };

export async function admittedUrls(
  collector: SitemapCollector,
  scope: Scope,
  signal?: AbortSignal,
) {
  const found = new Map<string, Found>();
  const admit = ([raw, page]: [string, ListedPage]) => {
    collector.pages.delete(raw);
    const admission = classifyUrlAdmission(raw, scope);
    if (!admission.accepted || !admission.url) return;
    const first = found.get(admission.hash);
    if (first) {
      first.sources = [...new Set([...first.sources, ...page.sources])];
      return;
    }
    const fields = {
      url: admission.url === raw ? raw : admission.url,
      hash: admission.hash,
      sourceKind: 'sitemap' as const,
    };
    const item = candidate(admission, fields);
    found.set(admission.hash, {
      entry: { item, lastmod: page.lastmod, declaredKind: null },
      sources: page.sources,
    });
  };
  await forEachYielding(collector.pages, admit, signal);
  const listed: ListedUrl[] = [];
  const declaredKinds = declaredKindReader();
  const list = ({ entry, sources }: Found) => {
    const read = listedAdmission(entry.item, sources, declaredKinds);
    entry.item = read.admission;
    entry.declaredKind = read.declaredKind;
    listed.push(entry);
  };
  await forEachYielding(found.values(), list, signal);
  listed.sort((a, b) => trackedOrder(a.item, b.item));
  return { discovered: found.size, listed };
}
