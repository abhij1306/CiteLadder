import { gunzipSync } from 'node:zlib';

import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { isRecord } from '../db/json.ts';

export class SitemapParseError extends Error {}
export class SitemapTooLargeError extends SitemapParseError {}
export type SitemapLimits = {
  maxDecodedBytes: number;
  maxUrls: number;
  maxIndexDepth: number;
  maxUrlChars: number;
};

const parser = new XMLParser({
  ignoreAttributes: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
  removeNSPrefix: true,
  parseTagValue: false,
  htmlEntities: false,
  isArray: (name) => name === 'url' || name === 'sitemap',
});

function sitemapBytes(body: Buffer, contentType: string, maxBytes: number) {
  const gzip = (body[0] === 0x1f && body[1] === 0x8b) || contentType.toLowerCase().includes('gzip');
  if (!gzip) {
    if (body.length > maxBytes)
      throw new SitemapTooLargeError('sitemap exceeds the decoded byte cap');
    return body;
  }
  try {
    return gunzipSync(body, { maxOutputLength: maxBytes });
  } catch (error) {
    if (error instanceof RangeError)
      throw new SitemapTooLargeError('gzip sitemap exceeds the decoded byte cap');
    throw new SitemapParseError('malformed gzip sitemap');
  }
}

const loc = (entry: unknown) =>
  entry && typeof entry === 'object' && 'loc' in entry && typeof entry.loc === 'string'
    ? entry.loc.trim()
    : '';
const MAX_LASTMOD_CHARS = 64;
const lastmodOf = (entry: unknown) =>
  entry && typeof entry === 'object' && 'lastmod' in entry && typeof entry.lastmod === 'string'
    ? entry.lastmod.trim().slice(0, MAX_LASTMOD_CHARS)
    : '';

function lastmods(entries: unknown, { maxUrls, maxUrlChars }: SitemapLimits) {
  const declared = new Map<string, string>();
  for (const entry of (Array.isArray(entries) ? entries : []).slice(0, maxUrls)) {
    const url = loc(entry);
    const value = lastmodOf(entry);
    if (url && url.length <= maxUrlChars && value && !declared.has(url)) declared.set(url, value);
  }
  return declared;
}

export function parseSitemap(body: Buffer, contentType: string, limits: SitemapLimits) {
  const text = sitemapBytes(body, contentType, limits.maxDecodedBytes).toString('utf8');
  if (/<!ENTITY/iu.test(text)) throw new SitemapParseError('sitemap declares entities');
  if (XMLValidator.validate(text) !== true) throw new SitemapParseError('malformed sitemap XML');
  const document: Record<string, unknown> = parser.parse(text);
  const [rootName, root] = Object.entries(document).find(([key]) => !key.startsWith('?')) ?? [];
  const isIndex = rootName?.toLowerCase() === 'sitemapindex';
  const children = isRecord(root) ? root : {};
  const all = (entries: unknown) =>
    (Array.isArray(entries) ? entries : []).map(loc).filter(Boolean);
  const readable = (url: string) => url.length <= limits.maxUrlChars;
  const sitemaps = all(children.sitemap);
  const urls = isIndex ? [] : all(children.url).filter(readable);
  const named = isIndex ? [...sitemaps, ...all(children.url)] : sitemaps;
  const references = named.filter(readable);
  const refs = references.slice(0, limits.maxUrls).flatMap((ref) => sitemapRef(ref) ?? []);
  return {
    urls: urls.slice(0, limits.maxUrls),
    lastmod: isIndex ? new Map<string, string>() : lastmods(children.url, limits),
    refs: [...new Set(refs)],
    truncated:
      references.length < named.length ||
      urls.length > limits.maxUrls ||
      references.length > limits.maxUrls,
  };
}

export type SitemapDocument = ReturnType<typeof parseSitemap>;

export function sitemapRef(value: string) {
  try {
    const url = new URL(value.trim());
    url.hash = '';
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

const JUDGED_REFS_PER_PLACE = 10;
const ESCAPED_BYTE_CHARS = 3;
const UNLISTED: readonly string[] = [];

type CollectorOptions = {
  limits: SitemapLimits;
  maxSiteUrls: number;
  maxRetainedBytes: number;
  maxUrlSources: number;
  seeds: Iterable<string>;
  maxReferences: number;
  follows: (ref: string) => boolean;
};

export type ListedPage = { sources: readonly string[]; lastmod: string | null };

function storedBytes(text: string) {
  const bytes = Buffer.byteLength(text);
  if (bytes === text.length) return bytes;
  const escaped = Buffer.byteLength(text.replaceAll(/\p{ASCII}+/gu, ''));
  return bytes + (ESCAPED_BYTE_CHARS - 1) * escaped;
}

export class SitemapCollector {
  readonly pages = new Map<string, ListedPage>();
  readonly #visited = new Set<string>();
  readonly limits: SitemapLimits;
  readonly #options: CollectorOptions;
  truncated = false;
  cutOtherwise = false;
  #retained = 0;
  #judged = 0;
  readonly #followed: Set<string>;
  constructor(options: CollectorOptions) {
    this.limits = options.limits;
    this.#options = options;
    this.#followed = new Set(options.seeds);
  }
  #record(source: string, urls: Iterable<string>, lastmod: ReadonlyMap<string, string>) {
    const shared = new Map<readonly string[], readonly string[]>([[UNLISTED, [source]]]);
    for (const url of urls) {
      const page = this.pages.get(url);
      if (!page) continue;
      const known = page.sources;
      if (known.length < this.#options.maxUrlSources && !known.includes(source)) {
        const sources = shared.get(known) ?? [...known, source];
        shared.set(known, sources);
        page.sources = sources;
      }
      const declared = lastmod.get(url);
      if (!declared || page.lastmod !== null) continue;
      this.#retained += declared.length;
      page.lastmod = declared;
    }
  }
  get full() {
    return this.atUrlLimit || this.#retained >= this.#options.maxRetainedBytes;
  }
  get atUrlLimit() {
    return this.pages.size >= this.#options.maxSiteUrls;
  }
  #cut() {
    this.truncated = true;
    this.cutOtherwise = true;
  }
  #withinBudget(items: readonly string[]) {
    const kept: string[] = [];
    for (const item of items) {
      if (this.#retained >= this.#options.maxRetainedBytes) break;
      this.#retained += storedBytes(item);
      kept.push(item);
    }
    return kept;
  }
  #followable(named: readonly string[]) {
    const places = Math.max(0, this.#options.maxReferences - this.#followed.size);
    const left = this.#options.maxReferences * JUDGED_REFS_PER_PLACE - this.#judged;
    const judgements = this.#judged + Math.min(places * JUDGED_REFS_PER_PLACE, left);
    const refs: string[] = [];
    let fresh = 0;
    for (const ref of named) {
      if (this.#visited.has(ref)) continue;
      const followed = this.#followed.has(ref);
      const room = fresh < places && this.#judged < judgements;
      if (!followed && room) this.#judged += 1;
      if (followed || (room && this.#options.follows(ref))) {
        if (!followed) fresh += 1;
        refs.push(ref);
      } else this.#cut();
    }
    return refs;
  }
  add(source: string, document: SitemapDocument, depth: number) {
    this.#visited.add(sitemapRef(source) ?? source);
    const listed = new Set(document.urls);
    const unlisted = [...listed].filter((url) => !this.pages.has(url));
    const room = Math.max(0, this.#options.maxSiteUrls - this.pages.size);
    const kept = this.#withinBudget(unlisted.slice(0, room));
    if (document.truncated || kept.length < Math.min(room, unlisted.length)) this.#cut();
    if (kept.length < unlisted.length) this.truncated = true;
    for (const url of kept) this.pages.set(url, { sources: UNLISTED, lastmod: null });
    this.#record(source, listed, document.lastmod);
    const refs = this.#followable(document.refs);
    if (depth >= this.limits.maxIndexDepth) {
      if (refs.length) this.#cut();
      return [];
    }
    const fresh = refs.filter((ref) => !this.#followed.has(ref));
    const followed = this.#withinBudget(fresh);
    if (followed.length < fresh.length) this.#cut();
    for (const ref of followed) this.#followed.add(ref);
    return refs.filter((ref) => this.#followed.has(ref));
  }
}
