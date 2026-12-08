const ITEM = /^(\d+)\.\s+(\S.*)$/;
const PRICE = /^#{1,3}\s+([$€£¥₹]\s?\d.*)$/;
const LINK_ONLY = /^(\[[^\]]+\]\([^)]+\)\s*)+$/;
const MAX_LABELS = 2;
const MAX_DETAILS = 2;
const MAX_TITLE = 80;
const BULLETS = /^([-*]\s+\S.*)(\n[-*]\s+\S.*)*$/;

const FENCE_LINE = /^\s*(?:```|~~~)/;
const isFenceLine = (line: string) => FENCE_LINE.test(line);

class Blocks {
  readonly #raw: string[];
  at = 0;
  constructor(markdown: string) {
    this.#raw = markdown.split(/\n{2,}/);
  }
  get current() {
    return (this.#raw[this.at] ?? '').trim();
  }
  get raw() {
    return this.#raw[this.at] ?? '';
  }
  get done() {
    return this.at >= this.#raw.length;
  }
  take() {
    return (this.#raw[this.at++] ?? '').trim();
  }
  takeRaw() {
    return this.#raw[this.at++] ?? '';
  }
}

const opensOrClosesFence = (block: string) =>
  block.split('\n').filter(isFenceLine).length % 2 === 1;

const startsCard = (block: string) => ITEM.test(block) || block.startsWith('#');
const isDetail = (block: string) =>
  block !== '' && !startsCard(block) && !LINK_ONLY.test(block) && !block.includes('\n');

function takeWhile(blocks: Blocks, keep: (block: string) => boolean, max: number) {
  const taken: string[] = [];
  while (!blocks.done && taken.length < max && keep(blocks.current)) taken.push(blocks.take());
  return taken;
}

const isTitle = (block: string) =>
  isDetail(block) && block.length <= MAX_TITLE && !/[.:!?]$/.test(block) && !BULLETS.test(block);

function namedCard(blocks: Blocks) {
  const start = blocks.at;
  const titles = takeWhile(blocks, isTitle, MAX_LABELS);
  const price = PRICE.exec(blocks.current);
  const name = titles.at(-1);
  if (!name || !price) {
    blocks.at = start;
    return null;
  }
  blocks.take();
  const meta = isDetail(blocks.current) && !BULLETS.test(blocks.current) ? [blocks.take()] : [];
  const bullets = BULLETS.test(blocks.current) ? blocks.take().split('\n') : [];
  const head = [`**${name}**`, ...titles.slice(0, -1)].join(' · ');
  const line = [`- ${head} — ${price[1]}`, ...meta].join(' · ');
  return [line, ...bullets.map((bullet) => `  ${bullet}`)].join('\n');
}

function card(blocks: Blocks) {
  const start = blocks.at;
  const item = ITEM.exec(blocks.take());
  const labels = takeWhile(blocks, (block) => !PRICE.test(block) && !startsCard(block), MAX_LABELS);
  const price = PRICE.exec(blocks.current);
  if (!item || !price) {
    blocks.at = start;
    return null;
  }
  blocks.take();
  const details = takeWhile(blocks, isDetail, MAX_DETAILS);
  if (LINK_ONLY.test(blocks.current)) details.push(blocks.take());
  const head = [`**${item[2]}**`, ...labels].join(' · ');
  return `${item[1]}. ${head} — ${price[1]}: ${details.join(' ')}`.trimEnd();
}

const ENTITY = /<Entity\s[^>]*\/>/g;
const ENTITY_VALUE = /\svalue="([^"]*)"/;
const TEXT_TAG = /^<text\b[^>]*>(.*)<\/text>$/;
const WIDGET_LINE = /^<\/?[A-Za-z][^>]*>$|\{turn\w*\.[\w\\]+\}/;
const GLUED_LINKS = /(\]\([^)\s]+\))(?=\[)/g;

function unwrapWidgetLine(line: string) {
  const text = TEXT_TAG.exec(
    line.replaceAll(ENTITY, (tag) => ENTITY_VALUE.exec(tag)?.[1] ?? '').trim(),
  );
  if (text) return WIDGET_LINE.test(text[1] ?? '') ? null : `\n**${text[1]}**`;
  return WIDGET_LINE.test(line.trim()) ? null : line;
}

function cleanProse(markdown: string) {
  return markdown
    .split('\n')
    .flatMap((line) => unwrapWidgetLine(line) ?? [])
    .join('\n')
    .replaceAll(GLUED_LINKS, '$1 · ');
}

export function normalizeCloroMarkdown(markdown: string) {
  const cleaned = fencedParts(markdown)
    .map((part, index) => (index % 2 === 1 ? part : cleanProse(part)))
    .join('');
  return foldProductCards(cleaned);
}

function fencedParts(markdown: string) {
  const lines = markdown.split('\n');
  const fences = lines.flatMap((line, index) => (isFenceLine(line) ? [index] : []));
  const parts: string[] = [];
  let lead = '';
  let from = 0;
  for (let pair = 0; pair + 1 < fences.length; pair += 2) {
    const open = fences[pair] ?? 0;
    const close = fences[pair + 1] ?? 0;
    const prose = lines.slice(from, open).map((line) => `${line}\n`);
    parts.push(lead + prose.join(''), lines.slice(open, close + 1).join('\n'));
    lead = '\n';
    from = close + 1;
  }
  parts.push(from < lines.length ? lead + lines.slice(from).join('\n') : '');
  return parts;
}

function foldProductCards(markdown: string) {
  const blocks = new Blocks(markdown);
  const out: string[] = [];
  let list: string[] = [];
  let fenced = false;
  let folded = false;
  while (!blocks.done) {
    if (fenced || opensOrClosesFence(blocks.raw)) {
      if (opensOrClosesFence(blocks.raw)) fenced = !fenced;
      if (list.length) out.push(list.join('\n'));
      list = [];
      out.push(blocks.takeRaw());
      continue;
    }
    const line = card(blocks) ?? namedCard(blocks);
    if (line) {
      folded = true;
      list.push(line);
      continue;
    }
    if (list.length) out.push(list.join('\n'));
    list = [];
    out.push(blocks.takeRaw());
  }
  if (list.length) out.push(list.join('\n'));
  return folded ? out.join('\n\n') : markdown;
}
