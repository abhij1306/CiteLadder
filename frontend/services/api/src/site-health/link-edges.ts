import type { CompactLinks } from './link-compact.ts';

type Numbers = Int32Array | Float64Array | Uint8Array;
class Column<T extends Numbers> {
  values: T;
  length = 0;
  readonly make: (size: number) => T;
  constructor(make: (size: number) => T) {
    this.make = make;
    this.values = make(1024);
  }
  push(value: number) {
    if (this.length === this.values.length) {
      const grown = this.make(this.values.length * 2);
      grown.set(this.values);
      this.values = grown;
    }
    this.values[this.length] = value;
    this.length += 1;
  }
  done() {
    return this.values.subarray(0, this.length);
  }
}
const ints = () => new Column((size) => new Int32Array(size));
const read = (values: Numbers, at: number) => values[at] ?? 0;

export type EdgeInput = {
  source: number;
  target: number;
  url: number;
  count: number;
  flags: number;
  weight: number;
  anchors: number[];
};

function inboundIndex(target: Numbers, pageCount: number) {
  const start = new Int32Array(pageCount + 1);
  for (const page of target) if (page >= 0) start[page + 1] = read(start, page + 1) + 1;
  for (let page = 0; page < pageCount; page += 1)
    start[page + 1] = read(start, page + 1) + read(start, page);
  const edges = new Int32Array(read(start, pageCount));
  const fill = start.slice(0, pageCount);
  for (let edge = 0; edge < target.length; edge += 1) {
    const page = read(target, edge);
    if (page < 0) continue;
    edges[read(fill, page)] = edge;
    fill[page] = read(fill, page) + 1;
  }
  return { start, edges };
}
const span = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from) }, (_, at) => from + at);

export class EdgeColumns {
  readonly #source = ints();
  readonly #target = ints();
  readonly #url = ints();
  readonly #count = ints();
  readonly #flags = new Column((size) => new Uint8Array(size));
  readonly #weight = new Column((size) => new Float64Array(size));
  readonly #anchorStart = ints();
  readonly #anchors = ints();
  readonly #pageStart = ints();
  readonly links: CompactLinks;
  readonly nodes: string[];
  constructor(links: CompactLinks, nodes: string[]) {
    this.links = links;
    this.nodes = nodes;
  }
  text(index: number) {
    return this.links.strings[index] ?? '';
  }
  urlOf(target: number, url: number) {
    return target >= 0 ? (this.nodes[target] ?? '') : this.text(url);
  }
  startPage() {
    this.#pageStart.push(this.#source.length);
  }
  push(edge: EdgeInput) {
    this.#source.push(edge.source);
    this.#target.push(edge.target);
    this.#url.push(edge.url);
    this.#count.push(edge.count);
    this.#flags.push(edge.flags);
    this.#weight.push(edge.weight);
    this.#anchorStart.push(this.#anchors.length / 2);
    for (const value of edge.anchors) this.#anchors.push(value);
  }
  finish() {
    this.#pageStart.push(this.#source.length);
    this.#anchorStart.push(this.#anchors.length / 2);
    return new LinkEdges(this, {
      source: this.#source.done(),
      target: this.#target.done(),
      url: this.#url.done(),
      count: this.#count.done(),
      flags: this.#flags.done(),
      weight: this.#weight.done(),
      anchorStart: this.#anchorStart.done(),
      anchors: this.#anchors.done(),
      pageStart: this.#pageStart.done(),
    });
  }
}

type Columns = Record<
  | 'source'
  | 'target'
  | 'url'
  | 'count'
  | 'flags'
  | 'weight'
  | 'anchorStart'
  | 'anchors'
  | 'pageStart',
  Numbers
>;

export class LinkEdges {
  readonly #columns: Columns;
  readonly #names: EdgeColumns;
  readonly #inbound: { start: Int32Array; edges: Int32Array };
  constructor(names: EdgeColumns, columns: Columns) {
    this.#names = names;
    this.#columns = columns;
    this.#inbound = inboundIndex(columns.target, columns.pageStart.length - 1);
  }
  get size() {
    return this.#columns.source.length;
  }
  source(edge: number) {
    return read(this.#columns.source, edge);
  }
  target(edge: number) {
    return read(this.#columns.target, edge);
  }
  count(edge: number) {
    return read(this.#columns.count, edge);
  }
  flags(edge: number) {
    return read(this.#columns.flags, edge);
  }
  has(edge: number, flag: number) {
    return (this.flags(edge) & flag) !== 0;
  }
  weight(edge: number) {
    return read(this.#columns.weight, edge);
  }
  targetUrl(edge: number) {
    return this.#names.urlOf(this.target(edge), read(this.#columns.url, edge));
  }
  anchors(edge: number) {
    const { anchorStart, anchors } = this.#columns;
    return span(read(anchorStart, edge), read(anchorStart, edge + 1)).map((at) => ({
      text: this.#names.text(read(anchors, at * 2)),
      region: this.#names.text(read(anchors, at * 2 + 1)),
    }));
  }
  outgoing(page: number) {
    const { pageStart } = this.#columns;
    return span(read(pageStart, page), read(pageStart, page + 1));
  }
  inbound(page: number) {
    const { start, edges } = this.#inbound;
    return span(read(start, page), read(start, page + 1)).map((at) => read(edges, at));
  }
}
