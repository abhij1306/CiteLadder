import {
  defaultTreeAdapter,
  parse,
  parseFragment,
  type DefaultTreeAdapterTypes,
  type TreeAdapter,
} from 'parse5';

import { policy } from '../config.ts';

export type HtmlNode = DefaultTreeAdapterTypes.Node;
export type HtmlElement = DefaultTreeAdapterTypes.Element;
export type HtmlText = DefaultTreeAdapterTypes.TextNode;
export const NOT_READ: ReadonlySet<string> = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'iframe',
]);
const META_CHARSET = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/iu;
const SNIFF_BYTES = 1024;

const { markup_max_depth: maxDepth, markup_max_nodes: maxNodes } = policy.web_fetch;

export class MarkupLimitError extends Error {
  constructor() {
    super('Markup exceeds the size limit for one document');
    this.name = 'MarkupLimitError';
  }
}

type Tree = TreeAdapter<DefaultTreeAdapterTypes.DefaultTreeAdapterMap>;
function boundedTree(): Tree {
  let nodes = 0;
  let depth = 0;
  const count = (added: number) => {
    nodes += added;
    if (nodes > maxNodes) throw new MarkupLimitError();
  };
  return {
    ...defaultTreeAdapter,
    createElement(tagName, namespace, attrs) {
      count(1 + attrs.length);
      return defaultTreeAdapter.createElement(tagName, namespace, attrs);
    },
    createCommentNode(data) {
      count(1);
      return defaultTreeAdapter.createCommentNode(data);
    },
    insertText(parent, text) {
      const before = parent.childNodes.length;
      defaultTreeAdapter.insertText(parent, text);
      count(parent.childNodes.length - before);
    },
    insertTextBefore(parent, text, reference) {
      const before = parent.childNodes.length;
      defaultTreeAdapter.insertTextBefore(parent, text, reference);
      count(parent.childNodes.length - before);
    },
    onItemPush() {
      if (++depth > maxDepth) throw new MarkupLimitError();
    },
    onItemPop() {
      depth--;
    },
  };
}
export const parseDocument = (html: string) => parse(html, { treeAdapter: boundedTree() });

function parsePrefix(html: string) {
  const root = defaultTreeAdapter.createDocument();
  try {
    parse(html, { treeAdapter: { ...boundedTree(), createDocument: () => root } });
    return { root, complete: true };
  } catch (error) {
    if (error instanceof MarkupLimitError) return { root, complete: false };
    throw error;
  }
}

function decoder(label: string | undefined) {
  if (!label) return undefined;
  try {
    return new TextDecoder(label);
  } catch {
    return undefined;
  }
}
function markup(body: Buffer, charset: string) {
  const declared = META_CHARSET.exec(body.subarray(0, SNIFF_BYTES).toString('latin1'))?.[1];
  return (decoder(charset) ?? decoder(declared) ?? new TextDecoder('utf-8')).decode(body);
}
export const document = (body: Buffer, charset = '') => parseDocument(markup(body, charset));
export const documentPrefix = (body: Buffer, charset = '') => parsePrefix(markup(body, charset));
export const isElement = (node: HtmlNode): node is HtmlElement => 'tagName' in node;
const isText = (node: HtmlNode): node is HtmlText => node.nodeName === '#text';
function pushReversed<T, U>(stack: U[], items: readonly T[], map: (item: T) => U) {
  for (let index = items.length - 1; index >= 0; index--) stack.push(map(items[index]!));
}
const same = <T>(item: T) => item;
export function* elements(root: HtmlNode, tag?: string): Generator<HtmlElement> {
  const pending: HtmlNode[] = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if (isElement(node) && (!tag || node.tagName === tag)) yield node;
    if ('childNodes' in node) pushReversed(pending, node.childNodes, same);
  }
}
const isTemplate = (node: HtmlElement): node is DefaultTreeAdapterTypes.Template =>
  node.tagName === 'template' && 'content' in node;
export function* anchorElements(
  root: HtmlNode,
): Generator<{ anchor: HtmlElement; inTemplate: boolean }> {
  const pending: { node: HtmlNode; inTemplate: boolean }[] = [{ node: root, inTemplate: false }];
  while (pending.length) {
    const { node, inTemplate } = pending.pop()!;
    if (isElement(node) && node.tagName === 'a') yield { anchor: node, inTemplate };
    const content = isElement(node) && isTemplate(node) ? node.content : null;
    let children: readonly HtmlNode[] = [];
    if (content) children = content.childNodes;
    else if ('childNodes' in node) children = node.childNodes;
    const nested = inTemplate || content !== null;
    pushReversed(pending, children, (child) => ({ node: child, inTemplate: nested }));
  }
}
export function* textNodes(
  root: HtmlNode,
  enters: (node: HtmlNode) => boolean = () => true,
): Generator<HtmlText> {
  const pending: HtmlNode[] = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if (!enters(node)) continue;
    if (isText(node)) yield node;
    if ('childNodes' in node) pushReversed(pending, node.childNodes, same);
  }
}
export const attribute = (node: HtmlElement, name: string) =>
  node.attrs.find((a) => a.name === name)?.value ?? '';
export const hasAttribute = (node: HtmlElement, name: string) =>
  node.attrs.some((a) => a.name === name);
export function parentElement(node: HtmlNode): HtmlElement | null {
  const parent = 'parentNode' in node ? node.parentNode : null;
  return parent && isElement(parent) ? parent : null;
}
export function* ancestors(node: HtmlNode): Generator<HtmlElement> {
  for (let current = parentElement(node); current; current = parentElement(current)) yield current;
}
export const childElements = (node: HtmlElement) => node.childNodes.filter(isElement);
export function textContent(root: HtmlNode): string {
  let text = '';
  for (const node of textNodes(root)) text += node.value;
  return text.trim();
}
export function visibleText(root: HtmlNode, prune = true): string {
  const fragments: string[] = [];
  const pending: HtmlNode[] = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if (isElement(node) && prune && NOT_READ.has(node.tagName)) continue;
    if (isText(node)) fragments.push(node.value);
    if ('childNodes' in node) pushReversed(pending, node.childNodes, same);
  }
  return fragments.join(' ').replaceAll(/\s+/gu, ' ').trim();
}
export function openingText(root: HtmlNode, maxChars: number, skipped = NOT_READ): string {
  const words: string[] = [];
  let size = 0;
  for (const { value } of textNodes(root, (node) => !skipped.has(node.nodeName)))
    for (const [word] of value.matchAll(/\S+/gu)) {
      words.push(word);
      size += word.length + 1;
      if (size > maxChars) return words.join(' ').slice(0, maxChars);
    }
  return words.join(' ');
}
export const fragmentText = (html: string) =>
  visibleText(parseFragment(html, { treeAdapter: boundedTree() }));
export function documentBaseUrl(root: HtmlNode, documentUrl: string): string {
  for (const base of elements(root, 'base')) {
    if (!hasAttribute(base, 'href')) continue;
    try {
      const resolved = new URL(attribute(base, 'href').trim(), documentUrl);
      return ['http:', 'https:'].includes(resolved.protocol) ? resolved.href : documentUrl;
    } catch {
      return documentUrl;
    }
  }
  return documentUrl;
}
