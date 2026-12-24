import { createHash } from 'node:crypto';
import { getDomain } from 'tldts';

import { compareIdentityText } from '../analysis/comparison.ts';
import { ignoredQueryKey } from '../page-identity.ts';
import { publicUrl } from '../safe-fetch.ts';

const UNRESERVED = /[A-Za-z0-9\-._~]/u;
const PATH_UNSAFE = /[^A-Za-z0-9/%:@!$&'()*+,;=~\-._]/gu;
const escapeByte = (char: string) => `%${char.codePointAt(0)!.toString(16).toUpperCase()}`;
const quote = (value: string) => encodeURIComponent(value).replaceAll(/[!'()*]/gu, escapeByte);
const PLAIN = /^[A-Za-z0-9\-._~]*$/u;
const quotePlus = (value: string) =>
  PLAIN.test(value) ? value : quote(value).replaceAll('%20', '+');

function canonicalPath(pathname: string) {
  const decoded = pathname.replaceAll(/%([0-9a-f]{2})/giu, (_raw, hex: string) => {
    const char = String.fromCodePoint(Number.parseInt(hex, 16));
    return UNRESERVED.test(char) ? char : `%${hex.toUpperCase()}`;
  });
  return decoded.replaceAll(PATH_UNSAFE, quote);
}

export function canonicalIdentity(value: string, base?: string) {
  const url = publicUrl(value, base);
  url.hostname = url.hostname.replace(/\.$/u, '');
  url.pathname = canonicalPath(url.pathname);
  const pairs = [...url.searchParams]
    .filter(([key]) => !ignoredQueryKey(key))
    .sort((a, b) => compareIdentityText(a[0], b[0]) || compareIdentityText(a[1], b[1]));
  url.search = pairs.map(([key, item]) => `${quotePlus(key)}=${quotePlus(item)}`).join('&');
  return {
    url: url.href,
    hash: createHash('sha256').update(url.href).digest('hex'),
    domain: getDomain(url.hostname) ?? url.hostname,
  };
}
export const hostTwin = (host: string) => (host.startsWith('www.') ? host.slice(4) : `www.${host}`);
export function hostTwinHash(value: string): string | null {
  try {
    const url = new URL(value);
    url.hostname = hostTwin(url.hostname);
    return canonicalIdentity(url.href).hash;
  } catch {
    return null;
  }
}

export function canonicalUrl(value: unknown, base?: string): string | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    return canonicalIdentity(value, base).url;
  } catch {
    return null;
  }
}

export function rootUrlHash(rootUrl: string) {
  try {
    return canonicalIdentity(rootUrl).hash;
  } catch {
    return '';
  }
}
