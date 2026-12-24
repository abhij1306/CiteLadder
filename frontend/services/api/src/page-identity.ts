import { domainToASCII } from 'node:url';

import { crawlLogs } from './config/crawl-logs.ts';
import { crawlers } from './config/crawlers.ts';
import { siteHealth } from './config/site-health.ts';
import { compareIdentityText } from './analysis/comparison.ts';
import { hash } from './crypto-text.ts';
import { normalizeQuery } from './traffic/normalization.ts';
import { stripTrailing } from './text-order.ts';

const IGNORED_QUERY_KEYS: ReadonlySet<string> = new Set([
  ...siteHealth.tracking_params,
  ...siteHealth.ignored_query_keys,
]);

export function ignoredQueryKey(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    IGNORED_QUERY_KEYS.has(lower) ||
    siteHealth.tracking_param_prefixes.some((prefix) => lower.startsWith(prefix))
  );
}

const UNRESERVED = /[A-Za-z0-9\-._~]/u;
const SUB_DELIMITER = /[:@!$&'()*+,;=]/u;

export const literalSubDelimiters = (path: string) =>
  path.replaceAll(/%([0-9A-F]{2})/giu, (escaped, hex: string) => {
    const char = String.fromCodePoint(Number.parseInt(hex, 16));
    return SUB_DELIMITER.test(char) ? char : escaped;
  });

export function canonicalCitedPage(input: string): string | null {
  const page = canonicalPage(input);
  if (!page) return null;
  const cut = page.indexOf('?');
  const path = cut < 0 ? page : page.slice(0, cut);
  const literal = literalSubDelimiters(path);
  return cut < 0 ? literal : literal + page.slice(cut);
}

export function canonicalPage(input: string, origin?: string | null): string | null {
  try {
    let value = input.trim();
    if (!value) return null;
    if (!/^[a-z][a-z0-9+.-]*:/iu.test(value) && origin)
      value = new URL(value, `${stripTrailing(origin, '/')}/`).href;
    const parsed = new URL(value);
    const scheme = parsed.protocol.slice(0, -1);
    if (!siteHealth.web_fetch.schemes.includes(scheme) || parsed.username || parsed.password)
      return null;
    const raw = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)/iu.exec(value);
    if (!raw) return null;
    const [, rawAuthority, rawPath] = raw;
    if (rawAuthority === undefined || rawAuthority.includes('@')) return null;
    const rawHost = rawAuthority.replace(/:\d+$/u, '');
    const host = domainToASCII(normalizeQuery(stripTrailing(rawHost, '.')));
    if (!host) return null;
    const defaultPort = scheme === 'https' ? 443 : 80;
    const port = parsed.port ? Number(parsed.port) : defaultPort;
    if (!siteHealth.web_fetch.ports.includes(port)) return null;
    const path = (rawPath || '/').replace(/%([0-9a-f]{2})/giu, (_match, hex: string) => {
      const char = String.fromCodePoint(Number.parseInt(hex, 16));
      return UNRESERVED.test(char) ? char : `%${hex.toUpperCase()}`;
    });
    const encoded = [...path]
      .map((char) =>
        /[A-Za-z0-9/%:@!$&'()*+,;=~._-]/u.test(char) ? char : encodeURIComponent(char),
      )
      .join('');
    const pairs = [...parsed.searchParams].filter(([key]) => !ignoredQueryKey(key));
    pairs.sort(([ak, av], [bk, bv]) => compareIdentityText(ak, bk) || compareIdentityText(av, bv));
    const quote = (s: string) =>
      encodeURIComponent(s)
        .replaceAll(/[!'()*]/gu, (c) => `%${c.codePointAt(0)!.toString(16).toUpperCase()}`)
        .replaceAll('%20', '+');
    const query = pairs.map(([k, v]) => `${quote(k)}=${quote(v)}`).join('&');
    const authority = port === defaultPort ? host : `${host}:${port}`;
    const search = query ? `?${query}` : '';
    return `${scheme}://${authority}${encoded}${search}`;
  } catch {
    return null;
  }
}

const MAX_CANONICAL_URL = 4096;

function decodedPath(canonical: string): string | null {
  try {
    const path = decodeURIComponent(new URL(canonical).pathname);
    return path.includes('\0') ? null : path;
  } catch {
    return null;
  }
}

function redactSecrets(path: string) {
  let text = path,
    redacted = false;
  for (const pattern of crawlLogs.secret_path_patterns)
    text = text.replace(new RegExp(pattern, 'giu'), () => {
      redacted = true;
      return '[redacted]';
    });
  return { text, redacted };
}

export function redactedPath(path: string): string {
  const decoded = path.replaceAll(/(?:%[0-9a-f]{2})+/giu, (bytes) =>
    Buffer.from(bytes.replaceAll('%', ''), 'hex').toString('utf8'),
  );
  const { text, redacted } = redactSecrets(decoded);
  return redacted ? text.replaceAll('\0', '') : path;
}

export function pathIdentity(path: string, origin: string) {
  const withoutQuery = path.split(/[?#]/u)[0]!;
  const canonical = canonicalPage(withoutQuery, origin);
  if (!canonical) return null;
  const decoded = decodedPath(canonical);
  if (decoded === null) return null;
  const { text: display, redacted } = redactSecrets(decoded);
  if (display.length > 2048 || (!redacted && canonical.length > MAX_CANONICAL_URL)) return null;
  const folder =
    '/' + display.split('/').filter(Boolean).slice(0, crawlLogs.folder_depth).join('/');
  const lower = display.toLowerCase();
  const resource = crawlers.resource_rules.find(
    (rule) =>
      rule.paths.some((value) => lower === value.toLowerCase()) ||
      rule.extensions.some((value) => lower.endsWith(value.toLowerCase())),
  );
  return {
    display_path: display,
    canonical_url: redacted ? null : canonical,
    identity: redacted ? 'non_joinable' : 'exact',
    identity_reason: redacted ? 'redacted_secret' : null,
    url_hash: redacted ? null : hash(canonical),
    folder,
    resource_class: resource?.resource_class ?? 'page',
  };
}

export function landingPage(path: string, host: string, hosts: ReadonlySet<string>) {
  const normalizedHost = host.toLowerCase();
  if (!hosts.has(normalizedHost) || path === '(not set)') return null;
  const origin = `https://${normalizedHost}`;
  const page = canonicalPage(path.split(/[?#]/u)[0]!, origin);
  return page && new URL(page).origin === origin && pathIdentity(page, origin)?.identity === 'exact'
    ? page
    : null;
}
