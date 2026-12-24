import { record } from '../db/json.ts';
import { policy } from '../config.ts';
import { forEachYielding } from '../event-loop.ts';
import { WorkerMemoryLimitError } from '../workers/compute-thread.ts';
import { linkTargetUrl } from './discovery-links.ts';

export type LinkPage = {
  id: string;
  url: string;
  finalUrl: string;
  artifactId: string;
  facts: Record<string, unknown>;
  aliases: string[];
};
export type CompactPage = {
  id: string;
  url: string;
  finalUrl: string;
  artifactId: string;
  aliases: string[];
  title: string;
  h1: string;
  links: Int32Array;
};
export type CompactLinks = { strings: string[]; pages: CompactPage[] };

const RENDERED = 1;
export const MAIN = 2;
export const NOFOLLOW = 4;
export const FOLLOW = 8;
export const REL_TOKENS = [
  ['nofollow', 16],
  ['sponsored', 32],
  ['ugc', 64],
] as const;
export const LINK_STRIDE = 4;

export function pageAnchors(facts: Record<string, unknown>) {
  const links = record(facts.links);
  const list = (raw: unknown, rendered: boolean) =>
    (Array.isArray(raw) ? raw : []).map((value) => ({ anchor: record(value), rendered }));
  return [...list(links.anchors, true), ...list(links.unrendered_anchors, false)];
}
export function normalizedText(text: string) {
  return text.toLowerCase().trim().replaceAll(/\s+/gu, ' ');
}
function relTokens(raw: unknown) {
  let values: unknown[] = [];
  if (Array.isArray(raw)) values = raw;
  else if (typeof raw === 'string') values = raw.replaceAll(',', ' ').split(/\s+/u);
  return new Set(
    values
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
}
function linkFlags(anchor: Record<string, unknown>, rendered: boolean, pageNofollow: boolean) {
  const rel = relTokens(anchor.rel);
  const nofollow = pageNofollow || rel.has('nofollow');
  let flags = nofollow ? NOFOLLOW : FOLLOW;
  if (rendered) flags |= RENDERED;
  if (rendered && anchor.region === 'main') flags |= MAIN;
  for (const [token, bit] of REL_TOKENS) if (rel.has(token)) flags |= bit;
  return flags;
}
function internalTarget(anchor: Record<string, unknown>, finalUrl: string) {
  if (anchor.is_internal !== true || typeof anchor.url !== 'string') return null;
  return linkTargetUrl(anchor.url, finalUrl) || null;
}
const anchorText = (anchor: Record<string, unknown>) =>
  normalizedText(typeof anchor.anchor_text === 'string' ? anchor.anchor_text : '');
const regionOf = (anchor: Record<string, unknown>) =>
  typeof anchor.region === 'string' ? anchor.region : 'unknown';
function h1Text(facts: Record<string, unknown>) {
  const headings = record(facts.headings).h1_texts;
  return Array.isArray(headings)
    ? headings.filter((value) => typeof value === 'string').join(' ')
    : '';
}

export class LinkCompactor {
  readonly strings: string[] = [];
  readonly pages: CompactPage[] = [];
  links = 0;
  #chars = 0;
  readonly #index = new Map<string, number>();
  #id(value: string) {
    let index = this.#index.get(value);
    if (index === undefined) {
      this.#chars += value.length;
      if (this.#chars > policy.site_health.link_metrics.max_text_chars)
        throw new WorkerMemoryLimitError('link text');
      index = this.strings.length;
      this.strings.push(value);
      this.#index.set(value, index);
    }
    return index;
  }
  async add(page: LinkPage, signal?: AbortSignal) {
    const { facts } = page;
    const pageNofollow = record(facts.robots).nofollow === true;
    const links: number[] = [];
    const link = ({ anchor, rendered }: ReturnType<typeof pageAnchors>[number]) => {
      const url = internalTarget(anchor, page.finalUrl);
      if (!url) return;
      const text = rendered ? anchorText(anchor) : '';
      links.push(
        this.#id(url),
        linkFlags(anchor, rendered, pageNofollow),
        text ? this.#id(text) : -1,
        text ? this.#id(regionOf(anchor)) : -1,
      );
    };
    await forEachYielding(pageAnchors(facts), link, signal);
    this.links += links.length / LINK_STRIDE;
    this.pages.push({
      id: page.id,
      url: page.url,
      finalUrl: page.finalUrl,
      artifactId: page.artifactId,
      aliases: page.aliases,
      title: typeof facts.title === 'string' ? facts.title : '',
      h1: h1Text(facts),
      links: Int32Array.from(links),
    });
  }
  result(): CompactLinks {
    return { strings: this.strings, pages: this.pages };
  }
}
