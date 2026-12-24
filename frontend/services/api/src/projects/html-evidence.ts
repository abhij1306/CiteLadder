import { createHash } from 'node:crypto';

import type { DefaultTreeAdapterTypes } from 'parse5';

import { policy } from '../config.ts';
import { publicUrl } from '../safe-fetch.ts';
import { attribute, isElement, parseDocument } from '../web-evidence/html.ts';

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
export type PageEvidence = {
  source_id: string;
  processing_version: string;
  url: string;
  title: string;
  description: string;
  text: string;
  names: string[];
  links: { url: string; label: string }[];
  icons: string[];
};
const cfg = policy.brand_evidence;
const excluded = new Set(['script', 'style', 'noscript', 'template', 'svg', 'canvas']);
function* readableNodes(root: Node): Generator<Node> {
  const pending: Node[] = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    yield node;
    if (isElement(node) && excluded.has(node.tagName)) continue;
    if (!('childNodes' in node)) continue;
    for (const child of node.childNodes.toReversed()) pending.push(child);
  }
}
const compact = (value: string) => value.replaceAll(/\s+/gu, ' ').trim();
function textOf(root: Node, maxChars: number) {
  const fragments: string[] = [];
  let chars = 0;
  for (const node of readableNodes(root)) {
    if (!('value' in node) || node.nodeName !== '#text') continue;
    const value = compact(node.value);
    if (!value) continue;
    fragments.push(value);
    chars += value.length + 1;
    if (chars > maxChars) break;
  }
  return fragments.join(' ').slice(0, maxChars);
}
function collectLink(node: Element, result: PageEvidence) {
  const href = attribute(node, 'href');
  if (!href) return;
  try {
    const target = publicUrl(href, result.url);
    if (
      node.tagName === 'a' &&
      target.origin === new URL(result.url).origin &&
      result.links.length < cfg.max_navigation_links
    )
      result.links.push({ url: target.href, label: textOf(node, cfg.max_field_chars) });
    if (
      node.tagName === 'link' &&
      result.icons.length < cfg.max_icons &&
      !result.icons.includes(target.href) &&
      attribute(node, 'rel')
        .toLowerCase()
        .split(/\s+/u)
        .some((rel) => rel === 'icon' || rel.endsWith('-icon'))
    )
      result.icons.push(target.href);
  } catch {}
}
const SCHEMA_NAME = /"(?:name|brand)"\s*:\s*("(?:[^"\\]|\\.){1,255}")/gu;
function schemaNames(node: Element): string[] {
  if (node.tagName !== 'script' || attribute(node, 'type').toLowerCase() !== 'application/ld+json')
    return [];
  const [content] = node.childNodes;
  if (!content || !('value' in content)) return [];
  return [...content.value.matchAll(SCHEMA_NAME)].flatMap(([, literal = '']) => {
    try {
      return [String(JSON.parse(literal))];
    } catch {
      return [];
    }
  });
}
function collectNames(node: Element, result: PageEvidence) {
  const found =
    node.tagName === 'meta' && attribute(node, 'property').toLowerCase() === 'og:site_name'
      ? [attribute(node, 'content').slice(0, cfg.max_field_chars)]
      : schemaNames(node);
  for (const name of found.map(compact))
    if (name && result.names.length < cfg.max_names && !result.names.includes(name))
      result.names.push(name);
}
function collectElement(node: Element, result: PageEvidence) {
  collectNames(node, result);
  if (node.tagName === 'title') result.title = textOf(node, cfg.max_field_chars);
  if (node.tagName === 'meta' && attribute(node, 'name').toLowerCase() === 'description')
    result.description = attribute(node, 'content').slice(0, cfg.max_field_chars);
  if (node.tagName === 'body') result.text = textOf(node, cfg.max_page_chars);
  if (node.tagName === 'a' || node.tagName === 'link') collectLink(node, result);
}
export function extractPage(body: Buffer, url: string): PageEvidence {
  const root = parseDocument(body.toString('utf8'));
  const result: PageEvidence = {
    source_id: createHash('sha256').update(url).update('\0').update(body).digest('hex'),
    processing_version: cfg.version,
    url,
    title: '',
    description: '',
    text: '',
    names: [],
    links: [],
    icons: [],
  };
  for (const node of readableNodes(root)) if (isElement(node)) collectElement(node, result);
  return result;
}
function tokens(value: string) {
  return value.toLowerCase().match(/[a-z0-9]+/gu) ?? [];
}
function hasTerm(values: readonly string[], terms: readonly string[]) {
  return values.some((word) => terms.includes(word));
}
function hasPhrase(words: readonly string[], phrases: readonly string[]) {
  const text = ` ${words.join(' ')} `;
  return phrases.some((phrase) => text.includes(` ${phrase} `));
}
function offeringRank(link: { url: string; label: string }) {
  const path = tokens(new URL(link.url).pathname);
  if (
    hasPhrase(path, cfg.utility_link_phrases) ||
    hasPhrase(tokens(link.label), cfg.utility_link_phrases)
  )
    return -1;
  return Number(hasTerm(path, cfg.offering_hub_terms));
}
function labelFamily(label: string) {
  const words = label.toLowerCase().split(/\s+/u);
  const index = words.findIndex(
    (word, i) => i > 0 && i < words.length - 1 && (word === 'in' || word === 'at'),
  );
  return (index < 0 ? words : words.slice(0, index)).join(' ');
}
export function offeringLinks(pages: readonly PageEvidence[]) {
  const seen = new Set<string>();
  const candidates = pages.flatMap((page) =>
    page.links.map((link) => ({
      ...link,
      source: page.url,
      source_id: page.source_id,
      processing_version: page.processing_version,
    })),
  );
  const selected = candidates
    .filter((link) => {
      const url = new URL(link.url);
      const words = tokens(`${url.pathname} ${link.label}`);
      const label = link.label.toLowerCase();
      if (
        seen.has(link.url) ||
        cfg.navigation_verbs.includes(label) ||
        cfg.locale_labels.includes(label) ||
        link.label.length < cfg.offering_label_min_chars ||
        link.label.split(/\s+/u).length > cfg.offering_label_max_words ||
        hasTerm(words, cfg.utility_link_terms) ||
        hasTerm(words, cfg.editorial_link_terms) ||
        hasTerm(tokens(label), cfg.junk_label_terms) ||
        new RegExp(cfg.detail_path_pattern, 'iu').test(url.href) ||
        new RegExp(cfg.person_label_pattern, 'iu').test(label) ||
        url.pathname.split('/').filter(Boolean).length > cfg.offering_max_path_depth
      )
        return false;
      seen.add(link.url);
      return true;
    })
    .sort((a, b) => offeringRank(b) - offeringRank(a));
  const prefixes = new Map<string, number>();
  const sourcePages = new Map<string, number>();
  const families = new Map<string, number>();
  return selected
    .filter((link) => {
      const prefix = new URL(link.url).pathname.split('/')[1] ?? '';
      const family = labelFamily(link.label);
      if (
        (prefixes.get(prefix) ?? 0) >= cfg.max_nodes_per_prefix ||
        (sourcePages.get(link.source) ?? 0) >= cfg.max_nodes_per_page ||
        (families.get(family) ?? 0) >= cfg.max_nodes_per_label_family
      )
        return false;
      prefixes.set(prefix, (prefixes.get(prefix) ?? 0) + 1);
      sourcePages.set(link.source, (sourcePages.get(link.source) ?? 0) + 1);
      families.set(family, (families.get(family) ?? 0) + 1);
      return true;
    })
    .slice(0, cfg.max_offering_nodes);
}
