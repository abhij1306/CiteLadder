const SENTENCE_END = /[.!?:]$/;
const PUNCTUATION_START = /^[,.;:!?)]/;
const LOWER_START = /^[a-z(]/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s+\S/;
const RULE = /^(?:\*\s*){3,}$|^(?:-\s*){3,}$/;
const STRUCTURAL = /^(?:#|\||```|~~~|>| {4}|\t)/;
const LINK_ONLY = /^\[[^\]]+\]\([^)\s]+\)$/;
const RELATIVE_LINK = /\[([^[\]]*)\]\((\/[^)\s]*)\)/g;
const MAX_TITLE = 80;
const INDENTED_CODE = /^(?: {4}|\t)(?!\s*(?:[-*+]|\d+\.)\s)/;
const CODE_SPAN = /(`[^`]*`)/;

const lastLine = (block: string) => block.trimEnd().split('\n').at(-1) ?? '';
const isRule = (block: string | undefined) => RULE.test(block?.trim() ?? '');
const isStructural = (line: string) => STRUCTURAL.test(line) || isRule(line);

function googleTarget(path: string) {
  if (!path.startsWith('/url?')) return null;
  const target = new URLSearchParams(path.slice('/url?'.length)).get('url') ?? '';
  return /^https?:\/\//.test(target) ? target : null;
}

const resolveLinksIn = (prose: string) =>
  prose.replaceAll(RELATIVE_LINK, (_link, text: string, path: string) => {
    const target = googleTarget(path);
    return target ? `[${text}](${target})` : text;
  });

export function resolveRelativeLinks(markdown: string) {
  return markdown
    .split('\n')
    .map((line) =>
      INDENTED_CODE.test(line)
        ? line
        : line
            .split(CODE_SPAN)
            .map((part, index) => (index % 2 === 1 ? part : resolveLinksIn(part)))
            .join(''),
    )
    .join('\n');
}

function continues(previous: string, next: string) {
  const head = lastLine(previous);
  const tail = next.trim();
  if (!head.trim() || !tail || isStructural(head) || isStructural(next) || LIST_ITEM.test(next))
    return false;
  if (/[ \t]$/.test(previous) || PUNCTUATION_START.test(tail)) return true;
  return LOWER_START.test(tail) && !SENTENCE_END.test(head.trim());
}

export function rejoinFragments(blocks: readonly string[]) {
  const out: string[] = [];
  for (const block of blocks) {
    const previous = out.at(-1);
    if (previous === undefined || !continues(previous, block)) {
      out.push(block);
      continue;
    }
    const tail = block.trimStart();
    out[out.length - 1] = `${previous.trimEnd()}${PUNCTUATION_START.test(tail) ? '' : ' '}${tail}`;
  }
  return out;
}

const isLine = (block: string | undefined): block is string =>
  block !== undefined &&
  block.trim() !== '' &&
  !block.trim().includes('\n') &&
  !isStructural(block) &&
  !LIST_ITEM.test(block);

const isTitle = (block: string | undefined): block is string =>
  isLine(block) &&
  block.trim().length <= MAX_TITLE &&
  !/[.:!?,;]$/.test(block.trim()) &&
  !LINK_ONLY.test(block.trim());

const bold = (title: string) => (/^\*\*.*\*\*$/.test(title) ? title : `**${title}**`);

function carouselItem(blocks: readonly string[], at: number) {
  const title = blocks[at + 1];
  if (!isRule(blocks[at]) || !isTitle(title)) return null;
  const detail = blocks[at + 2];
  const head = `- ${bold(title.trim())}`;
  return isLine(detail)
    ? { item: `${head}: ${detail.trim()}`, next: at + 3 }
    : { item: head, next: at + 2 };
}

export function foldCarousels(blocks: readonly string[]) {
  const out: string[] = [];
  let items: string[] = [];
  let at = 0;
  while (at < blocks.length) {
    const carousel = carouselItem(blocks, at);
    if (carousel) {
      items.push(carousel.item);
      at = carousel.next;
      continue;
    }
    if (items.length) out.push(items.join('\n'));
    if (!(items.length && isRule(blocks[at]))) out.push(blocks[at] ?? '');
    items = [];
    at += 1;
  }
  if (items.length) out.push(items.join('\n'));
  return out;
}

export const dedentLinks = (blocks: readonly string[]) =>
  blocks.map((block) =>
    LINK_ONLY.test(block.trim()) && !INDENTED_CODE.test(block) ? block.trim() : block,
  );

export function titleLists(blocks: readonly string[], hasHeadings: boolean) {
  return blocks.map((block, index) => {
    const next = blocks[index + 1];
    if (!isTitle(block) || next === undefined || !LIST_ITEM.test(next)) return block;
    const title = block.trim();
    return hasHeadings ? bold(title) : `### ${title.replace(/^\*\*(.*)\*\*$/, '$1')}`;
  });
}
