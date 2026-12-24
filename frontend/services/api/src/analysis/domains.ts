import { getDomain } from 'tldts';

import { policy } from '../config.ts';
import { scalarText, stripLeading, stripTrailing } from '../text-order.ts';

export function normalizeDomain(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  const text = value.trim();
  try {
    const url = new URL(text.includes('://') ? text : `https://${text}`);
    return stripLeading(stripTrailing(url.hostname.toLowerCase(), '.'), '.').replace(/^www\./u, '');
  } catch {
    return '';
  }
}

export function siteDomain(value: unknown): string | null {
  const host = normalizeDomain(value);
  if (!host) return null;
  const platform = policy.discovery.constants.shared_platform_domains.find((domain) =>
    host.endsWith(`.${domain}`),
  );
  if (platform)
    return host
      .split('.')
      .slice(-(platform.split('.').length + 1))
      .join('.');
  return getDomain(host, { allowPrivateDomains: true });
}

export function domainMatches(candidate: unknown, target: unknown): boolean {
  const left = normalizeDomain(candidate);
  const right = normalizeDomain(target);
  return Boolean(left && right && (left === right || left.endsWith(`.${right}`)));
}

type HostSet = { hosts: ReadonlySet<string>; longest: number };
const hostSets = new WeakMap<readonly unknown[], HostSet>();
function hostSet(targets: readonly unknown[]): HostSet {
  let found = hostSets.get(targets);
  if (!found) {
    const hosts = new Set(targets.map(normalizeDomain).filter(Boolean));
    let longest = 0;
    for (const host of hosts) longest = Math.max(longest, host.length);
    found = { hosts, longest };
    hostSets.set(targets, found);
  }
  return found;
}

export function domainIn(candidate: unknown, targets: readonly unknown[]): boolean {
  const host = normalizeDomain(candidate);
  if (!host) return false;
  const { hosts, longest } = hostSet(targets);
  let at = 0;
  do {
    if (host.length - at <= longest && hosts.has(host.slice(at))) return true;
    at = host.indexOf('.', at) + 1;
  } while (at > 0);
  return false;
}

const searchResultPages = policy.source_pages.search_result_pages.map(([host, path, query]) => ({
  host: new RegExp(host, 'u'),
  path: new RegExp(path, 'u'),
  query,
}));

export function isSearchResultsPage(value: unknown): boolean {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const raw = value.trim();
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    const host = stripTrailing(url.hostname.toLowerCase(), '.');
    return searchResultPages.some(
      (page) =>
        page.host.test(host) && page.path.test(url.pathname) && url.searchParams.has(page.query),
    );
  } catch {
    return false;
  }
}

const googleRedirect = new RegExp(policy.source_pages.google_redirect, 'iu');
const googleHost = new RegExp(policy.source_pages.google_host, 'iu');

export const isGoogleRedirect = (value: unknown) =>
  typeof value === 'string' && googleRedirect.test(value.trim());

export const isGoogleHost = (value: unknown) => googleHost.test(normalizeDomain(value));

export function redirectDomain(named: unknown): string {
  const site = normalizeDomain(named);
  return getDomain(site) && !isGoogleHost(site) ? site : '';
}

export const linkDomain = (link: { url: unknown; domain: unknown }) =>
  isGoogleRedirect(link.url)
    ? redirectDomain(link.domain)
    : scalarText(link.domain) || normalizeDomain(link.url);

export function isGroundingRedirect(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const raw = value.trim();
  if (!raw) return false;
  if (isGoogleRedirect(raw)) return true;
  try {
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    const host = stripTrailing(url.hostname, '.');
    return policy.source_pages.redirect_hosts.some(
      (redirect) => host === redirect || host.endsWith(`.${redirect}`),
    );
  } catch {
    return false;
  }
}
