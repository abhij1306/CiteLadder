import {
  attribute,
  isElement,
  parentElement,
  type HtmlElement,
  type HtmlNode,
  type HtmlText,
} from '../../web-evidence/html.ts';
import { limits, squash } from './policy.ts';

const ELEMENT_WORK = 16;
const INK_WORK = 4;
const NONE = -1;
const SMALL_ATTRIBUTES = { count: 8, chars: 512 };

export class AnalysisLimitError extends Error {
  constructor() {
    super('Page is too complex to analyze');
    this.name = 'AnalysisLimitError';
  }
}

const cell = (cells: ArrayLike<number>, at: number) => cells[at] ?? NONE;
const textValue = (node: HtmlNode) =>
  node.nodeName === '#text' && 'value' in node ? node.value : undefined;
const childrenOf = (node: HtmlNode): readonly HtmlNode[] =>
  'childNodes' in node ? node.childNodes : [];

function sizeOf(root: HtmlNode) {
  let [nodes, ink] = [1, 0];
  const pending = [root];
  for (let node = pending.pop(); node; node = pending.pop())
    for (const child of childrenOf(node)) {
      if (textValue(child)?.trim()) ink++;
      if (!isElement(child)) continue;
      nodes++;
      pending.push(child);
    }
  return { nodes, ink };
}

class DocumentIndex {
  readonly at = new Map<HtmlNode, number>();
  readonly nodes: HtmlNode[] = [];
  readonly ends: Int32Array;
  readonly parents: Int32Array;
  readonly depths: Int32Array;
  readonly orders: Int32Array;
  readonly inkFrom: Int32Array;
  readonly inkTo: Int32Array;
  readonly ink: HtmlText[] = [];
  readonly plainFrom: Int32Array;
  readonly plainTo: Int32Array;
  readonly squashedFrom: Int32Array;
  readonly squashedTo: Int32Array;
  readonly wordsFrom: Int32Array;
  readonly wordsTo: Int32Array;
  plain = '';
  squashed = '';
  #work = limits.analysis_work_units;

  constructor(root: HtmlNode) {
    const size = sizeOf(root);
    this.ends = new Int32Array(size.nodes);
    this.parents = new Int32Array(size.nodes);
    this.depths = new Int32Array(size.nodes);
    this.orders = new Int32Array(size.nodes);
    this.inkFrom = new Int32Array(size.nodes);
    this.inkTo = new Int32Array(size.nodes);
    this.plainFrom = new Int32Array(size.ink);
    this.plainTo = new Int32Array(size.ink);
    this.squashedFrom = new Int32Array(size.ink);
    this.squashedTo = new Int32Array(size.ink);
    this.wordsFrom = new Int32Array(size.ink);
    this.wordsTo = new Int32Array(size.ink);
    this.#read(root);
  }

  #open(node: HtmlNode, parent: number, order: number) {
    const at = this.nodes.push(node) - 1;
    this.at.set(node, at);
    this.parents[at] = parent;
    this.depths[at] = parent === NONE ? 0 : cell(this.depths, parent) + 1;
    this.orders[at] = order;
    this.inkFrom[at] = this.ink.length;
    return at;
  }

  #read(root: HtmlNode) {
    const text = new TextWriter(this);
    const stack = [{ node: root, at: this.#open(root, NONE, 0), next: 0, order: 0 }];
    for (let current = stack.at(-1); current; current = stack.at(-1)) {
      const child = childrenOf(current.node)[current.next++];
      if (!child) {
        this.ends[current.at] = this.nodes.length;
        this.inkTo[current.at] = this.ink.length;
        stack.pop();
      } else if (child.nodeName === '#text' && 'value' in child) text.add(child);
      else if (isElement(child)) {
        const at = this.#open(child, current.at, current.order++);
        stack.push({ node: child, at, next: 0, order: 0 });
      }
    }
    text.finish();
  }

  element(at: number) {
    const node = this.nodes[at];
    return node && isElement(node) ? node : undefined;
  }

  spend(units: number) {
    this.#work -= units;
    if (this.#work < 0) throw new AnalysisLimitError();
  }
}

class TextWriter {
  readonly #page: DocumentIndex;
  readonly #plain: string[] = [];
  readonly #squashed: string[] = [];
  #plainLength = 0;
  #squashedLength = 0;
  #words = 0;
  #gap = false;

  constructor(page: DocumentIndex) {
    this.#page = page;
  }

  add(node: HtmlText) {
    const value = node.value.trim();
    const start = this.#plainLength;
    this.#plain.push(node.value);
    this.#plainLength += node.value.length;
    if (!value) {
      this.#gap = true;
      return;
    }
    const page = this.#page;
    const at = page.ink.push(node) - 1;
    const lead = node.value.length - node.value.trimStart().length;
    const separated = this.#gap || lead > 0;
    if (separated) {
      this.#squashed.push(' ');
      this.#squashedLength++;
    }
    this.#gap = lead + value.length < node.value.length;
    const text = squash(value);
    page.plainFrom[at] = start + lead;
    page.plainTo[at] = start + lead + value.length;
    page.squashedFrom[at] = this.#squashedLength;
    this.#squashed.push(text);
    this.#squashedLength += text.length;
    page.squashedTo[at] = this.#squashedLength;
    page.wordsFrom[at] = this.#words + Number(separated);
    this.#words = page.wordsFrom[at] + text.split(' ').length - 1;
    page.wordsTo[at] = this.#words;
  }

  finish() {
    this.#page.plain = this.#plain.join('');
    this.#page.squashed = this.#squashed.join('');
  }
}

const pages = new WeakMap<HtmlNode, DocumentIndex>();
let latest: WeakRef<DocumentIndex> | undefined;

function pageOf(node: HtmlNode) {
  const recent = latest?.deref();
  if (recent?.at.has(node)) return recent;
  let root = node;
  while ('parentNode' in root && root.parentNode) root = root.parentNode;
  const page = pages.get(root) ?? new DocumentIndex(root);
  pages.set(root, page);
  latest = new WeakRef(page);
  return page;
}

function locate(node: HtmlNode) {
  const page = pageOf(node);
  const at = page.at.get(node) ?? NONE;
  return { page, at, end: cell(page.ends, at) };
}

function perPage<T extends NonNullable<unknown>>(read: (page: DocumentIndex) => T) {
  const cache = new WeakMap<DocumentIndex, T>();
  return (page: DocumentIndex): T => {
    const known = cache.get(page);
    if (known !== undefined) return known;
    const value = read(page);
    cache.set(page, value);
    return value;
  };
}

export function perElement<T extends NonNullable<unknown>>(read: (node: HtmlElement) => T) {
  const cacheOf = perPage(() => new Map<HtmlElement, T>());
  return (node: HtmlElement): T => {
    const cache = cacheOf(pageOf(node));
    const known = cache.get(node);
    if (known !== undefined) return known;
    const value = read(node);
    cache.set(node, value);
    return value;
  };
}

function hasSmallAttributes({ attrs }: HtmlElement) {
  if (attrs.length > SMALL_ATTRIBUTES.count) return false;
  let chars = 0;
  for (const { value } of attrs) chars += value.length;
  return chars <= SMALL_ATTRIBUTES.chars;
}

export function ownAttributes<T extends NonNullable<unknown>>(read: (node: HtmlElement) => T) {
  const cached = perElement(read);
  return (node: HtmlElement): T => (hasSmallAttributes(node) ? read(node) : cached(node));
}

export function nearest(test: (node: HtmlElement) => boolean, boundary?: HtmlNode) {
  const positions = perPage((page) => {
    const top = boundary ? (page.at.get(boundary) ?? NONE) : NONE;
    const end = boundary ? cell(page.ends, top) : page.nodes.length;
    const found = new Int32Array(page.nodes.length).fill(NONE);
    for (let at = top + 1; at < end; at++) {
      const node = page.element(at);
      if (node && test(node)) found[at] = at;
      else found[at] = cell(found, cell(page.parents, at));
    }
    return found;
  });
  return (node: HtmlElement) => {
    const { page, at } = locate(node);
    return page.element(cell(positions(page), at)) ?? null;
  };
}

export function inherited(test: (node: HtmlElement) => boolean, boundary?: HtmlNode) {
  const closest = nearest(test, boundary);
  return (node: HtmlElement) => closest(node) !== null;
}

export const ownsText = (node: HtmlElement) =>
  node.childNodes.some((child) => Boolean(textValue(child)?.trim()));

export type Positions = (page: DocumentIndex) => Int32Array;

export const elementPositions = (test: (node: HtmlElement) => boolean): Positions =>
  perPage((page) => {
    const found: number[] = [];
    for (let at = 0; at < page.nodes.length; at++) {
      const node = page.element(at);
      if (node && test(node)) found.push(at);
    }
    return Int32Array.from(found);
  });

function lowerBound(size: number, isBefore: (index: number) => boolean) {
  let low = 0;
  let high = size;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (isBefore(middle)) low = middle + 1;
    else high = middle;
  }
  return low;
}

function firstIn(page: DocumentIndex, found: Int32Array, [from, end]: [number, number]) {
  const at = found[lowerBound(found.length, (index) => cell(found, index) < from)];
  return at !== undefined && at < end ? page.element(at) : undefined;
}

export function firstWithin(node: HtmlNode, positions: Positions, scanned = Infinity) {
  const { page, at, end } = locate(node);
  return firstIn(page, positions(page), [at, Math.min(end, at + scanned)]);
}

export function firstBelow(node: HtmlNode, positions: Positions) {
  const { page, at, end } = locate(node);
  return firstIn(page, positions(page), [at + 1, end]);
}

export function lastBefore(siblings: readonly HtmlElement[], node: HtmlElement) {
  const { page, at } = locate(node);
  const isBefore = (index: number) => {
    const sibling = siblings[index];
    return sibling !== undefined && (page.at.get(sibling) ?? NONE) < at;
  };
  return siblings[lowerBound(siblings.length, isBefore) - 1];
}

export function contains(ancestor: HtmlNode, node: HtmlNode, maxDepth = Infinity) {
  const { page, at, end } = locate(ancestor);
  const inner = page.at.get(node);
  return (
    inner !== undefined &&
    at <= inner &&
    inner < end &&
    cell(page.depths, inner) - cell(page.depths, at) < maxDepth
  );
}

export function elementDepth(node: HtmlElement) {
  const { page, at } = locate(node);
  return cell(page.depths, at) + (page.element(0) ? 1 : 0);
}

export function areAdjacent(left: HtmlElement, right: HtmlElement) {
  if (parentElement(left) !== parentElement(right)) return false;
  const { page, at } = locate(left);
  const other = page.at.get(right);
  return other !== undefined && Math.abs(cell(page.orders, at) - cell(page.orders, other)) === 1;
}

function* elementsIn(page: DocumentIndex, from: number, end: number): Generator<HtmlElement> {
  for (let at = from; at < end; at++) {
    page.spend(ELEMENT_WORK);
    const node = page.element(at);
    if (node) yield node;
  }
}

export function elementsBelow(node: HtmlNode) {
  const { page, at, end } = locate(node);
  return elementsIn(page, at + 1, end);
}

export function* anchorsIn(node: HtmlElement): Generator<HtmlElement> {
  if (node.tagName === 'a') yield node;
  for (const item of elementsBelow(node)) if (item.tagName === 'a') yield item;
}

export function elementsAfter(node: HtmlElement, scope: HtmlNode) {
  const { page, end } = locate(node);
  return elementsIn(page, end, locate(scope).end);
}

class PassageText {
  readonly text: string;
  readonly before: Int32Array;
  readonly starts: Int32Array;

  constructor(page: DocumentIndex, shows: (text: HtmlText) => boolean) {
    const chunks: string[] = [];
    const starts = [0];
    this.before = new Int32Array(page.ink.length + 1);
    page.ink.forEach((node, index) => {
      if (shows(node)) {
        const chunk = page.plain.slice(page.plainFrom[index], page.plainTo[index]);
        starts.push(cell(starts, chunks.push(chunk) - 1) + chunk.length + 1);
      }
      this.before[index + 1] = chunks.length;
    });
    this.text = chunks.join(' ');
    this.starts = Int32Array.from(starts);
  }

  read(from: number, to: number) {
    return this.text.slice(this.starts[from], cell(this.starts, to) - 1);
  }
}

export type Passages = (page: DocumentIndex) => PassageText;
export const passages = (shows: (text: HtmlText) => boolean): Passages =>
  perPage((page) => new PassageText(page, shows));
const everyPassage = passages(() => true);

export function passageText(node: HtmlNode, source: Passages, maxChars = Infinity) {
  const { page, at } = locate(node);
  const { before, starts } = source(page);
  const from = cell(before, cell(page.inkFrom, at));
  const to = cell(before, cell(page.inkTo, at));
  if (from >= to) return '';
  const limit = cell(starts, from) + maxChars;
  const kept = lowerBound(to - from, (index) => cell(starts, from + index + 1) < limit) + 1;
  return source(page).read(from, Math.min(to, from + kept));
}

function* chunksIn(page: DocumentIndex, source: PassageText, [inkFrom, inkTo]: [number, number]) {
  const end = cell(source.before, inkTo);
  for (let index = cell(source.before, inkFrom); index < end; index++) {
    const chunk = source.read(index, index + 1);
    page.spend(INK_WORK + chunk.length);
    yield chunk;
  }
}

export function chunksOf(node: HtmlNode, source: Passages = everyPassage) {
  const { page, at } = locate(node);
  return chunksIn(page, source(page), [cell(page.inkFrom, at), cell(page.inkTo, at)]);
}

export function* chunksOutside(node: HtmlNode, source: Passages, skipped: Positions) {
  const { page, at, end } = locate(node);
  const positions = skipped(page);
  let ink = cell(page.inkFrom, at);
  let next = lowerBound(positions.length, (index) => cell(positions, index) <= at);
  while (cell(positions, next) !== NONE && cell(positions, next) < end) {
    page.spend(ELEMENT_WORK);
    const skip = cell(positions, next);
    yield* chunksIn(page, source(page), [ink, cell(page.inkFrom, skip)]);
    ink = cell(page.inkTo, skip);
    const after = cell(page.ends, skip);
    next = lowerBound(positions.length, (index) => cell(positions, index) < after);
  }
  yield* chunksIn(page, source(page), [ink, cell(page.inkTo, at)]);
}

function inkOf(node: HtmlNode) {
  const { page, at } = locate(node);
  const [first, last] = [cell(page.inkFrom, at), cell(page.inkTo, at) - 1];
  return { page, first, last, blank: last < first };
}

export const spend = (node: HtmlNode, units: number) => pageOf(node).spend(units);

export function plainText(node: HtmlNode) {
  const { page, first, last, blank } = inkOf(node);
  return blank ? '' : page.plain.slice(page.plainFrom[first], page.plainTo[last]);
}

export function squashedText(node: HtmlNode) {
  const { page, first, last, blank } = inkOf(node);
  return blank ? '' : page.squashed.slice(page.squashedFrom[first], page.squashedTo[last]);
}

export function wordCount(node: HtmlNode) {
  const { page, first, last, blank } = inkOf(node);
  return blank ? 0 : cell(page.wordsTo, last) - cell(page.wordsFrom, first) + 1;
}

export function readText(node: HtmlNode, text = squashedText(node)) {
  spend(node, text.length);
  return text;
}

export const spacedText = (node: HtmlNode) => squash(passageText(node, everyPassage));

export const hiddenFromReaders = inherited(
  (node) =>
    node.tagName === 'template' ||
    node.attrs.some(({ name }) => name === 'hidden' || name === 'inert') ||
    attribute(node, 'aria-hidden').trim().toLowerCase() === 'true',
);
