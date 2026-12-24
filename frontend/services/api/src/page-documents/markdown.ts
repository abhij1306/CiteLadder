import { serialize, type DefaultTreeAdapterTypes } from 'parse5';
import rehypeParse from 'rehype-parse';
import rehypeRemark from 'rehype-remark';
import remarkGfm from 'remark-gfm';
import remarkStringify from 'remark-stringify';
import { unified } from 'unified';

import type { PageFields } from '../agent/outputs.ts';
import { policy } from '../config.ts';
import { pageScope, regionNodeIsVisible } from '../site-health/analysis/regions.ts';
import { extractSourcePage } from '../source-pages/extract.ts';
import {
  attribute,
  document,
  elements,
  MarkupLimitError,
  NOT_READ,
  openingText,
  textContent,
  visibleText,
  type HtmlElement,
  type HtmlNode,
} from '../web-evidence/html.ts';
import { nestedSilentRuns } from './silent-runs.ts';
import { writtenTableCells } from './table-size.ts';

const limits = policy.content_optimization.page_document;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;

export type PageReading =
  | { kind: 'document'; title: string; body: string; fields: PageFields }
  | { kind: 'no_content' }
  | { kind: 'too_long' };

const URL_ATTRIBUTES = new Set(['href', 'src']);
const isElement = (node: HtmlNode): node is HtmlElement => 'tagName' in node;

function absolute(value: string, base: string) {
  try {
    return new URL(value, base).href;
  } catch {
    return value;
  }
}

function urlResolver(base: string) {
  let room = limits.resolved_urls_max_chars;
  return (value: string) => {
    const url = absolute(value, base);
    room -= url.length;
    if (room < 0) throw new MarkupLimitError();
    return url;
  };
}

function copyOf(node: ChildNode, resolved: (value: string) => string): ChildNode {
  if (!isElement(node)) return { ...node, parentNode: null };
  return {
    ...node,
    attrs: node.attrs.map((attr) =>
      URL_ATTRIBUTES.has(attr.name) ? { ...attr, value: resolved(attr.value) } : attr,
    ),
    childNodes: [],
    parentNode: null,
  };
}

function isKept(child: ChildNode, cards: ReadonlySet<HtmlElement>) {
  if (child.nodeName === '#comment' || child.nodeName === '#documentType') return false;
  return !isElement(child) || (!cards.has(child) && regionNodeIsVisible(child));
}

function keptRegion(region: HtmlNode, cards: ReadonlySet<HtmlElement>, base: string): ParentNode {
  const root: ParentNode = { nodeName: '#document-fragment', childNodes: [] };
  const resolved = urlResolver(base);
  const pending: [HtmlNode, ParentNode][] = [[region, root]];
  while (pending.length) {
    const [source, target] = pending.pop()!;
    if (!('childNodes' in source)) continue;
    for (const child of source.childNodes) {
      if (!isKept(child, cards)) continue;
      const copy = copyOf(child, resolved);
      target.childNodes.push(copy);
      if (isElement(child) && 'childNodes' in copy) pending.push([child, copy]);
    }
  }
  return root;
}

const NOT_IN_MARKDOWN = new Set([
  ...NOT_READ,
  'caption',
  'command',
  'content',
  'datalist',
  'dialog',
  'element',
  'math',
  'menu',
  'menuitem',
  'noembed',
  'noframes',
  'optgroup',
  'option',
  'shadow',
  'title',
]);

const CELL_CHARS = '|   '.length;
const WRITTEN_AS_TEXT = ['code', 'kbd', 'listing', 'pre', 'samp', 'textarea', 'tt', 'var', 'xmp'];
const NOT_CONVERTED = new Set([...NOT_IN_MARKDOWN, ...WRITTEN_AS_TEXT, 'plaintext', 'select']);

const toMarkdown = unified()
  .use(rehypeParse, { fragment: true })
  .use(nestedSilentRuns)
  .use(rehypeRemark)
  .use(remarkGfm)
  .use(remarkStringify, { bullet: '-', emphasis: '_', fences: true, rule: '-' });

function jsonLd(root: HtmlNode) {
  const blocks: string[] = [];
  let size = 0;
  for (const node of elements(root, 'script')) {
    if (!attribute(node, 'type').toLowerCase().includes('ld+json')) continue;
    const block = textContent(node);
    if (!block) continue;
    if (size + block.length > limits.json_ld_max_chars) break;
    blocks.push(block);
    size += block.length + 2;
  }
  return blocks.join('\n\n');
}

function documentTitle(fields: PageFields, root: HtmlNode, finalUrl: string) {
  const heading = elements(root, 'h1').next().value;
  const title = fields.title || (heading ? visibleText(heading) : '') || finalUrl;
  return title.slice(0, limits.title_max_chars).trim();
}

export function readPageDocument(
  body: Buffer,
  page: { finalUrl: string; charset?: string },
): PageReading {
  const root = document(body, page.charset);
  const scope = pageScope(root, page.finalUrl);
  const region = keptRegion(scope.region, scope.cards, page.finalUrl);
  const most = limits.region_text_max_chars;
  if (openingText(region, most, NOT_IN_MARKDOWN).length >= most) return { kind: 'too_long' };
  const tree = toMarkdown.parse(serialize(region));
  if (writtenTableCells(tree, NOT_CONVERTED) * CELL_CHARS > limits.body_max_chars)
    return { kind: 'too_long' };
  const markdown = toMarkdown.stringify(toMarkdown.runSync(tree)).trim();
  if (!markdown) return { kind: 'no_content' };
  if (markdown.length > limits.body_max_chars) return { kind: 'too_long' };
  const { facts } = extractSourcePage(body, page.charset);
  const fields = {
    title: facts.title,
    meta_description: facts.meta_description,
    json_ld: jsonLd(root),
  };
  return {
    kind: 'document',
    title: documentTitle(fields, root, page.finalUrl),
    body: markdown,
    fields,
  };
}
