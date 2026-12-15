import type { InternalLinkPage } from '@citeladder/contracts/site-health';

import { policy } from '../config.ts';

const limits = policy.internal_links;
export type TermVector = Map<string, number>;

export function urlPath(url: string): string {
  const pathname = new URL(url).pathname;
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

export function pageName(title: string): string {
  return (title.split(/\s[|\-–—]\s/u).at(0) ?? title).trim();
}

const tokens = (text: string, stopWords: ReadonlySet<string>) =>
  (text.toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(
    (word) => !stopWords.has(word),
  );

function pageTerms(page: InternalLinkPage, stopWords: ReadonlySet<string>): string[] {
  const slug = urlPath(page.url).replaceAll(/[/_-]+/gu, ' ');
  return tokens(`${page.title} ${page.h1} ${slug}`, stopWords);
}

export function passageVector(text: string, stopWords: ReadonlySet<string>): TermVector {
  const counts = new Map<string, number>();
  for (const word of tokens(text, stopWords)) counts.set(word, (counts.get(word) ?? 0) + 1);
  const norm = Math.hypot(...counts.values()) || 1;
  return new Map([...counts].map(([word, count]) => [word, count / norm]));
}

export function cosine(a: TermVector, b: TermVector): number {
  const [small, large] = a.size < b.size ? [a, b] : [b, a];
  let sum = 0;
  for (const [word, x] of small) sum += x * (large.get(word) ?? 0);
  return sum;
}

export function pageVectors<T extends { page: InternalLinkPage; stopWords: ReadonlySet<string> }>(
  items: T[],
) {
  const termed = items.map((item) => ({ item, terms: pageTerms(item.page, item.stopWords) }));
  const frequency = new Map<string, number>();
  for (const { terms } of termed)
    for (const word of new Set(terms)) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  const size = items.length;
  const large = size >= limits.common_term_min_pages;
  const nodes = termed.map(({ item, terms }) => {
    const counts = new Map<string, number>();
    for (const word of terms) {
      const df = frequency.get(word) ?? 1;
      if (large && df > size * limits.common_term_fraction) continue;
      counts.set(word, (counts.get(word) ?? 0) + Math.log(1 + size / df));
    }
    const norm = Math.hypot(...counts.values()) || 1;
    return { ...item, vector: new Map([...counts].map(([word, x]) => [word, x / norm])) };
  });
  const generic = new Set(
    large
      ? [...frequency]
          .filter(([, count]) => count > size * limits.generic_anchor_fraction)
          .map(([word]) => word)
      : [],
  );
  return { nodes, generic };
}
