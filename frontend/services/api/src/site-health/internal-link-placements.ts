import type { InternalLinkPage, InternalLinkPlacement } from '@citeladder/contracts/site-health';

import { policy } from '../config.ts';
import { indexOfLinear } from '../text-order.ts';

const limits = policy.internal_links;
const stopSets = new Map<string, ReadonlySet<string>>(
  Object.entries(limits.stop_words).map(([language, list]) => [language, new Set<string>(list)]),
);
const englishStopWords = new Set<string>(limits.stop_words.en);
export const stopWordsFor = (language: string) => stopSets.get(language) ?? englishStopWords;

export type AnchorRules = { stopWords: ReadonlySet<string>; generic: ReadonlySet<string> };
const englishRules: AnchorRules = { stopWords: stopWordsFor('en'), generic: new Set() };

const segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const words = (text: string) => [...text.matchAll(/[\p{L}\p{N}]+/gu)];
type SourcePassages = NonNullable<InternalLinkPage['source_passages']>;

const markup = /<\/?[a-z][^<>]{0,300}>/giu;
const maskMarkup = (text: string) => text.replaceAll(markup, (tag) => ' '.repeat(tag.length));

export const plainText = (text: string) =>
  text.replaceAll(markup, ' ').replaceAll(/\s+/gu, ' ').trim();

function proseRanges(text: string, headings: string[]) {
  const ranges: { start: number; end: number }[] = [];
  let cursor = 0;
  for (const heading of headings) {
    if (!heading.trim()) continue;
    const index = indexOfLinear(text, heading, cursor);
    if (index < 0) continue;
    ranges.push({ start: cursor, end: index });
    cursor = index + heading.length;
  }
  ranges.push({ start: cursor, end: text.length });
  return ranges;
}

const repeatsAdjacentWord = (tokens: string[]) =>
  tokens.some((token, index) => index > 0 && token === tokens[index - 1]);

function usablePassage(value: string) {
  const tokens = words(value).map((token) => token[0].toLowerCase());
  return (
    value.length <= limits.max_passage_chars &&
    tokens.length >= limits.min_passage_words &&
    /[.!?。！？][\s"'’”)]*$/u.test(value) &&
    !repeatsAdjacentWord(tokens)
  );
}

export function sourcePassages(stored: string, headings: string[] = []): SourcePassages {
  const text = maskMarkup(stored);
  const passages: SourcePassages = [];
  for (const range of proseRanges(text, headings)) {
    for (const { segment, index: offset } of segmenter.segment(
      text.slice(range.start, range.end),
    )) {
      const index = range.start + offset;
      if (index + segment.length > limits.max_source_chars) return passages;
      const value = segment.trim();
      if (!usablePassage(value)) continue;
      const start = index + segment.indexOf(value);
      passages.push({ text: value, start, end: start + value.length });
      if (passages.length >= limits.max_passages) return passages;
    }
  }
  return passages;
}

type Token = ReturnType<typeof words>[number];
type AnchorContext = { passage: string; terms: Set<string>; stopWords: ReadonlySet<string> };

function anchorRun(first: Token, rest: Token[], context: AnchorContext) {
  let previous = first;
  let last = first;
  let taken = 1;
  let count = 1;
  for (const token of rest) {
    const word = token[0].toLowerCase();
    if (
      count >= limits.max_anchor_words ||
      !/^[\s-]+$/u.test(context.passage.slice(previous.index + previous[0].length, token.index)) ||
      (!context.terms.has(word) && !context.stopWords.has(word))
    )
      break;
    count += 1;
    previous = token;
    if (context.terms.has(word)) {
      last = token;
      taken = count;
    }
  }
  return { last, taken };
}

export function acceptsAnchor(anchor: string, names: ReadonlySet<string>, rules: AnchorRules) {
  const tokens = words(anchor).map((token) => token[0].toLowerCase());
  const content = tokens.filter((token) => !rules.stopWords.has(token)).length;
  if (anchor.length < limits.min_anchor_chars || anchor.length > limits.max_anchor_chars)
    return false;
  if (!content || tokens.length > limits.max_anchor_words) return false;
  const [only, ...more] = tokens;
  if (only !== undefined && !more.length) return names.has(only) && !rules.generic.has(only);
  return content >= limits.min_anchor_content_words || names.has(anchor.toLowerCase());
}

const escaped = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
function queryPattern(query: string) {
  const words = query
    .trim()
    .split(/\s+/u)
    .map(escaped)
    .join(String.raw`\s+`);
  return new RegExp(String.raw`(?<![\p{L}\p{N}])${words}(?![\p{L}\p{N}])`, 'iu');
}

function queryPlacements(
  passages: SourcePassages,
  queries: readonly string[],
  accepts: (anchor: string) => boolean,
) {
  const found: InternalLinkPlacement[] = [];
  for (const query of queries) {
    const pattern = queryPattern(query);
    for (const passage of passages) {
      const match = pattern.exec(passage.text);
      if (match && accepts(match[0]))
        found.push({ ...passage, anchor: match[0], anchor_start: match.index });
    }
  }
  return found;
}

export type PlacementTarget = { terms: Set<string>; names: string[]; queries?: readonly string[] };

export function sourcePlacements(
  passages: SourcePassages,
  target: PlacementTarget,
  rules: AnchorRules = englishRules,
): InternalLinkPlacement[] {
  const found: InternalLinkPlacement[] = [];
  const names = new Set(
    target.names
      .map((name) => name.trim().toLowerCase())
      .filter((name) => words(name).length === 1),
  );
  const accepts = (anchor: string) => acceptsAnchor(anchor, names, rules);
  for (const passage of passages) {
    const tokens = words(passage.text);
    const context = { passage: passage.text, terms: target.terms, stopWords: rules.stopWords };
    let resume = 0;
    for (const [index, first] of tokens.entries()) {
      if (index < resume || !target.terms.has(first[0].toLowerCase())) continue;
      const { last, taken } = anchorRun(first, tokens.slice(index + 1), context);
      const anchor = passage.text.slice(first.index, last.index + last[0].length);
      if (accepts(anchor)) found.push({ ...passage, anchor, anchor_start: first.index });
      resume = index + taken;
    }
  }
  const preferred = queryPlacements(passages, target.queries ?? [], accepts);
  const seen = new Set<string>();
  return [
    ...preferred,
    ...found.toSorted((a, b) => words(b.anchor).length - words(a.anchor).length),
  ]
    .filter((placement) => {
      const key = `${placement.start}:${placement.anchor_start}:${placement.anchor.length}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limits.max_placements);
}
