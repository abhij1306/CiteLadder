import { parse as parseHost } from 'tldts';

import { policy } from '../config.ts';
import { stripTrailing } from '../text-order.ts';
import { isHomepagePath, normalizedPath } from './routes.ts';
import { canonicalIdentity } from './url-identity.ts';

const crawl = policy.site_health.crawl;
const acquisition = policy.site_health.page_analysis.acquisition;
const reasons = crawl.exclusions;
const PATH_EXCLUSIONS = acquisition.hard_exclusion_path_patterns.map(
  (pattern) => new RegExp(pattern),
);
const HOST_EXCLUSIONS = new Set(acquisition.hard_exclusion_host_labels);
const QUERY_EXCLUSIONS = new Set(acquisition.hard_exclusion_query_keys);
const MAX_URL_CHARS = policy.site_health.page_analysis.facts.limits.url_chars;
const KINDS = Object.entries(crawl.page_kinds).toSorted(([, a], [, b]) => b.priority - a.priority);
const PRIORITIES = new Map(KINDS.map(([kind, { priority }]) => [kind, priority]));
export const kindPriority = (kind: string) =>
  PRIORITIES.get(kind) ?? crawl.page_kinds.other.priority;
const SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:/u;

export type Scope = { domain?: string };
export type Admission = {
  accepted: boolean;
  url: string | null;
  hash: string;
  reason: string | null;
  valueKind: string;
  priority: number;
  disposition: 'analyze' | 'inventory_only';
  dispositionReason: string;
  itemKind: string;
};

export function inScope(url: string, domain: string) {
  const root = domain.trim().replace(/\.$/u, '').toLowerCase();
  if (!root) return false;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === root || host.endsWith(`.${root}`);
}

const KIND_OF_WORD = new Map(
  KINDS.toReversed().flatMap(([kind, { path_words }], position) =>
    path_words.map((word) => [word, { kind, position }] as const),
  ),
);

function namedKind(segment: string) {
  const named = [segment, ...segment.split(/[-_.]+/u)].flatMap(
    (token) => KIND_OF_WORD.get(token) ?? [],
  );
  return named.toSorted((a, b) => b.position - a.position)[0]?.kind ?? null;
}

const SOURCE_KINDS = new Map(
  KINDS.flatMap(([kind, { sitemap_words }]) => sitemap_words.map((word) => [word, kind] as const)),
);
const NEUTRAL_WORDS = new Set(crawl.sitemap_neutral_words);
const NEUTRAL_TOKEN = new RegExp(crawl.sitemap_neutral_token_pattern, 'u');

const sitemapWords = (part: string) =>
  part
    .split(/[-_.]+/u)
    .map((token) => token.replace(/(?<!\d)\d+$/u, ''))
    .filter((token) => !NEUTRAL_TOKEN.test(token) && !NEUTRAL_WORDS.has(token));

function sourceKind(sitemapUrl: string) {
  const folders = (URL.parse(sitemapUrl)?.pathname.toLowerCase() ?? '').split('/').filter(Boolean);
  const fileWords = sitemapWords(folders.pop() ?? '');
  const fileKinds = fileWords.flatMap((word) => SOURCE_KINDS.get(word) ?? []);
  if (fileKinds.length < fileWords.length) return [];
  const folderKinds = folders.flatMap(sitemapWords).flatMap((word) => SOURCE_KINDS.get(word) ?? []);
  const kinds = new Set([...folderKinds, ...fileKinds]);
  return kinds.size === 1 ? [...kinds] : [];
}

export function declaredKindReader() {
  const known = new Map<string, readonly string[]>();
  return (sitemapUrl: string) => {
    const kinds = known.get(sitemapUrl) ?? sourceKind(sitemapUrl);
    known.set(sitemapUrl, kinds);
    return kinds;
  };
}

export function listedAdmission<T extends Pick<Admission, 'valueKind' | 'priority'>>(
  admission: T,
  sitemaps: Iterable<string>,
  declaredKinds: (sitemapUrl: string) => readonly string[] = sourceKind,
) {
  const declaredKind =
    admission.valueKind === 'homepage'
      ? null
      : ([...sitemaps]
          .flatMap(declaredKinds)
          .toSorted((a, b) => kindPriority(b) - kindPriority(a))[0] ?? null);
  return {
    admission: declaredKind
      ? { ...admission, valueKind: declaredKind, priority: kindPriority(declaredKind) }
      : admission,
    declaredKind,
  };
}

function valueKind(url: string) {
  const parsed = new URL(url);
  if (isHomepagePath(normalizedPath(parsed))) return 'homepage';
  const path = stripTrailing(parsed.pathname.toLowerCase(), '/');
  const segments = path.split('/').filter(Boolean);
  for (const segment of segments) {
    const kind = namedKind(segment);
    if (kind) return kind;
  }
  return 'other';
}

function resolve(raw: string, base: string | undefined) {
  if (!base) return raw;
  if (raw.includes('://') && !SCHEME_PREFIX.test(raw)) throw new Error('malformed reference');
  if (!SCHEME_PREFIX.test(raw) && !raw.startsWith('/')) {
    const first = raw.split('/', 1)[0]!.split('?', 1)[0]!.split('#', 1)[0]!;
    const parsed = parseHost(first);
    if (first.includes('.') && parsed.domain && (parsed.isIcann || parsed.isPrivate))
      throw new Error('scheme-less absolute reference');
  }
  return new URL(raw, base).href;
}

function queryRejection(url: URL) {
  const keys = [...url.searchParams.keys()].map((key) => key.toLowerCase());
  if (keys.some((key) => QUERY_EXCLUSIONS.has(key))) return reasons.hard_query;
  return null;
}
function canonicalRejection(canonical: URL, infrastructure: 'sitemap' | undefined) {
  if (HOST_EXCLUSIONS.has(canonical.hostname.toLowerCase().split('.')[0]!))
    return reasons.hard_host;
  const path = stripTrailing(canonical.pathname.toLowerCase(), '/') || '/';
  if (PATH_EXCLUSIONS.some((pattern) => pattern.test(path))) return reasons.hard_path;
  const sitemap =
    infrastructure === 'sitemap' &&
    crawl.sitemap_path_suffixes.some((suffix) => path.endsWith(suffix));
  if (
    !sitemap &&
    acquisition.hard_exclusion_extensions.some((extension) => path.endsWith(extension))
  )
    return reasons.hard_asset;
  if (canonical.href.length > MAX_URL_CHARS) return reasons.invalid;
  return null;
}

const rejected = (reason: string, url: string | null = null, kind = 'other'): Admission => ({
  accepted: false,
  url,
  hash: '',
  reason,
  valueKind: kind,
  priority: url ? kindPriority(kind) : 0,
  disposition: 'analyze',
  dispositionReason: 'html_content',
  itemKind: 'html_page',
});

export function classifyUrlAdmission(
  url: string,
  scope: Scope & { base?: string; infrastructure?: 'sitemap' } = {},
): Admission {
  let canonical: { url: string; hash: string };
  try {
    const resolved = resolve(String(url ?? '').trim(), scope.base);
    const query = queryRejection(new URL(resolved));
    if (query) return rejected(query);
    canonical = canonicalIdentity(resolved);
    const rejection = canonicalRejection(new URL(canonical.url), scope.infrastructure);
    if (rejection) return rejected(rejection);
  } catch {
    return rejected(reasons.invalid);
  }
  const kind = valueKind(canonical.url);
  if (scope.domain && !inScope(canonical.url, scope.domain))
    return rejected(reasons.out_of_scope, canonical.url, kind);
  const path = new URL(canonical.url).pathname.toLowerCase();
  const document = crawl.inventory_document_extensions.some((extension) =>
    path.endsWith(extension),
  );
  return {
    accepted: true,
    url: canonical.url,
    hash: canonical.hash,
    reason: null,
    valueKind: kind,
    priority: kindPriority(kind),
    disposition: document ? 'inventory_only' : 'analyze',
    dispositionReason: document ? 'document' : 'html_content',
    itemKind: document ? 'document' : 'html_page',
  };
}

export const hardExcluded = (url: URL) => !classifyUrlAdmission(url.href).accepted;
