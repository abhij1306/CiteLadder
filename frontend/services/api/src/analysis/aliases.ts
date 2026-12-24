import { policy } from '../config.ts';
import { casefold } from '../casefold.ts';
import { remembered } from '../lists.ts';
import { answerLinks, linkCover } from './answer-links.ts';
import { siteDomain } from './domains.ts';
import type { EntityPolicy } from './entity-matching.ts';
import { writtenAsBrand } from './mention-surface.ts';
import { phraseCover, phrasesOf, type Phrases } from './phrase-cover.ts';
import { hashOf, hashScale, indexWords, spanHash, type WordIndex } from './word-index.ts';

export type { EntityPolicy };

export const DENSE_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;
const WORDS = new Intl.Segmenter(undefined, { granularity: 'word' });

export function normalizeAlias(value: string): string {
  return casefold(value.normalize('NFKC'))
    .replaceAll('&', ' and ')
    .replaceAll(/[^\p{L}\p{M}\p{N}_ ]/gu, ' ')
    .trim()
    .replaceAll(/\s+/gu, ' ');
}

export const CONNECTOR = 'and';

export function aliasSpellings(alias: string): string[][] {
  const words = normalizeAlias(alias).split(' ').filter(Boolean);
  if (!words.length) return [];
  const min = policy.audits.analysis.alias_connector_part_min_chars;
  const spellings = [words];
  words.forEach((word, index) => {
    for (let at = word.indexOf(CONNECTOR, min); at !== -1; at = word.indexOf(CONNECTOR, at + 1)) {
      const [head, tail] = [word.slice(0, at), word.slice(at + CONNECTOR.length)];
      if (head.length < min || tail.length < min) continue;
      spellings.push([...words.slice(0, index), head, CONNECTOR, tail, ...words.slice(index + 1)]);
    }
  });
  return spellings;
}

const splitDense = (token: string) =>
  [...WORDS.segment(token)]
    .filter((segment) => segment.isWordLike)
    .map((segment) => segment.segment);

export function normalizeText(value: string): string {
  const normalized = normalizeAlias(value);
  if (!DENSE_SCRIPT.test(normalized)) return normalized;
  return normalized
    .split(' ')
    .flatMap((token) => (DENSE_SCRIPT.test(token) ? splitDense(token) : [token]))
    .join(' ');
}

const tokensOf = (value: string) => normalizeText(value).split(' ').filter(Boolean);

type Token = { word: string; start: number; end: number };
const AMPERSAND = /^[&\u{FE60}\u{FF06}]$/u;
const RAW_WORD = /[\p{L}\p{M}\p{N}_]+|[&\u{FE60}\u{FF06}]/gu;

function wordTokens(raw: string, start: number): Token[] {
  if (AMPERSAND.test(raw)) return [{ word: CONNECTOR, start, end: start + 1 }];
  if (DENSE_SCRIPT.test(raw))
    return [...WORDS.segment(raw)]
      .filter((segment) => segment.isWordLike)
      .flatMap((segment) =>
        normalizeAlias(segment.segment)
          .split(' ')
          .filter(Boolean)
          .map((word) => ({
            word,
            start: start + segment.index,
            end: start + segment.index + segment.segment.length,
          })),
      );
  const end = start + raw.length;
  return normalizeAlias(raw)
    .split(' ')
    .filter(Boolean)
    .map((word) => ({ word, start, end }));
}

type TextIndex = WordIndex & { tokens: readonly Token[]; linked: (at: number) => boolean };

const TEXT_CACHE_MAX = 16;
const textIndex = remembered(TEXT_CACHE_MAX, (text: string): TextIndex => {
  const tokens = [...text.matchAll(RAW_WORD)].flatMap((match) => wordTokens(match[0], match.index));
  return {
    ...indexWords(tokens.map((token) => token.word)),
    tokens,
    linked: linkCover(answerLinks(text)),
  };
});

type Spelling = { words: string[]; dense: boolean; spaced?: boolean };
type SpelledName = {
  joined: string;
  hash: number;
  mostWords: number;
  spellings: Spelling[];
};
const spelled = (joined: string, spellings: Spelling[]): SpelledName => ({
  joined,
  hash: hashOf(joined),
  mostWords: spellings.some(({ dense }) => dense)
    ? joined.length
    : Math.max(0, ...spellings.map(({ words }) => words.length)),
  spellings,
});

const NAME_CACHE_MAX = 512;
const spelledName = remembered(NAME_CACHE_MAX, (alias: string): SpelledName => {
  const spellings = aliasSpellings(alias);
  return spelled(
    spellings[0]?.join('') ?? '',
    spellings.map((words) => ({ words, dense: DENSE_SCRIPT.test(words.join('')) })),
  );
});

type NamesByLength = {
  length: number;
  scale: number;
  mostWords: number;
  byHash: Map<number, SpelledName[]>;
};

class NameIndex {
  private readonly byFirst = new Map<string, NamesByLength[]>();

  add(name: SpelledName): void {
    const length = name.joined.length;
    if (!length) return;
    const first = name.joined.charAt(0);
    const lengths = this.byFirst.get(first) ?? [];
    this.byFirst.set(first, lengths);
    let group = lengths.find((held) => held.length === length);
    if (!group) {
      group = { length, scale: hashScale(length), mostWords: 0, byHash: new Map() };
      const shorter = lengths.findIndex((held) => held.length < length);
      lengths.splice(shorter < 0 ? lengths.length : shorter, 0, group);
    }
    group.mostWords = Math.max(group.mostWords, name.mostWords);
    const names = group.byHash.get(name.hash);
    if (names) names.push(name);
    else group.byHash.set(name.hash, [name]);
  }

  *writtenAt(text: WordIndex, start: number): Generator<{ name: SpelledName; end: number }> {
    for (const group of this.byFirst.get(text.words[start]?.charAt(0) ?? '') ?? []) {
      const end = endOf(text, start, group);
      if (end === null) continue;
      for (const name of group.byHash.get(spanHash(text, { start, end }, group.scale)) ?? [])
        if (
          end - start <= name.mostWords &&
          text.joined.startsWith(name.joined, text.offsets[start])
        )
          yield { name, end };
    }
  }
}

function indexNames(names: readonly SpelledName[]): NameIndex {
  const index = new NameIndex();
  for (const name of names) index.add(name);
  return index;
}

export class NameFinder {
  private readonly index = new NameIndex();
  private readonly names = new Map<string, Set<string>>();
  private readonly indexed = new Set<string>();

  add(name: string): void {
    const written = spelledName(name);
    const same = this.names.get(written.joined) ?? new Set();
    this.names.set(written.joined, same.add(name));
    const key = `${written.mostWords} ${written.joined}`;
    if (this.indexed.has(key)) return;
    this.indexed.add(key);
    this.index.add(written);
  }

  possiblyIn(value: string): Set<string> {
    const text = textIndex(value);
    const written = new Set<string>();
    for (const start of text.words.keys())
      for (const { name } of this.index.writtenAt(text, start)) written.add(name.joined);
    return new Set([...written].flatMap((joined) => [...(this.names.get(joined) ?? [])]));
  }
}

const ARTICLE = 'the';
const compactName = (name: string) => {
  const compact = normalizeAlias(name).replaceAll(' ', '');
  return compact.startsWith(ARTICLE) ? compact.slice(ARTICLE.length) : compact;
};

export function writtenNames(name: string, candidates: readonly string[]): string[] {
  const compact = compactName(name);
  const written = new Map(
    candidates
      .filter((candidate) => compact && compactName(candidate) === compact)
      .map((candidate) => [normalizeAlias(candidate), candidate.trim()]),
  );
  written.delete(normalizeAlias(name));
  return [...written.values()];
}

function spacedForms(name: string): SpelledName[] {
  const word = normalizeAlias(name);
  if (!word || word.includes(' ') || DENSE_SCRIPT.test(word)) return [];
  return [...new Set([word, compactName(word)])].filter(Boolean).map((joined) => ({
    ...spelled(joined, [{ words: [joined], dense: false, spaced: true }]),
    mostWords: policy.audits.analysis.spaced_name_max_words,
  }));
}

const nameIndexes = new WeakMap<readonly string[], NameIndex>();
function nameIndex(aliases: readonly string[]): NameIndex {
  let index = nameIndexes.get(aliases);
  if (!index) {
    const names = aliases.map((alias) => ({ own: spelledName(alias), spaced: spacedForms(alias) }));
    index = indexNames([...names.map(({ own }) => own), ...names.flatMap(({ spaced }) => spaced)]);
    nameIndexes.set(aliases, index);
  }
  return index;
}

type Occurrence = { start: number; end: number; codePoints: number };

function endOf(
  text: WordIndex,
  start: number,
  { length, mostWords }: Pick<NamesByLength, 'length' | 'mostWords'>,
): number | null {
  const target = (text.offsets[start] ?? 0) + length;
  let low = start + 1;
  let high = Math.min(text.words.length, start + mostWords);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((text.offsets[middle] ?? Infinity) < target) low = middle + 1;
    else high = middle;
  }
  return text.offsets[low] === target ? low : null;
}

function* occurrences(
  text: WordIndex,
  names: NameIndex,
  writtenSpaced: (start: number, end: number) => boolean = () => false,
): Generator<{ span: Occurrence; spelling: Spelling }> {
  for (const start of text.words.keys())
    for (const { name, end } of names.writtenAt(text, start)) {
      const spelling = name.spellings.find(({ words, dense, spaced }) =>
        spaced
          ? end - start > 1 && writtenSpaced(start, end)
          : (dense || words.length >= end - start) && runEnd(text.words, start, words) === end,
      );
      if (!spelling) continue;
      yield {
        span: { start, end, codePoints: text.codePoints[start] ?? 0 },
        spelling,
      };
      break;
    }
}

function runEnd(tokens: readonly string[], start: number, words: readonly string[]) {
  let index = start;
  let word = 0;
  for (let target = words[word]; target !== undefined; target = words[word]) {
    const step = DENSE_SCRIPT.test(target)
      ? segmentedWord(tokens, index, target)
      : joinedWords(tokens[index], words, word);
    if (!step) return null;
    index += step.tokens;
    word += step.words;
  }
  return index;
}

function segmentedWord(tokens: readonly string[], index: number, word: string) {
  let candidate = '';
  let next = index;
  while (next < tokens.length && candidate.length < word.length) candidate += tokens[next++];
  return candidate === word ? { tokens: next - index, words: 1 } : null;
}

function joinedWords(token: string | undefined, words: readonly string[], word: number) {
  if (token === undefined) return null;
  let candidate = '';
  let next = word;
  while (next < words.length && candidate.length < token.length) candidate += words[next++];
  return candidate === token ? { tokens: 1, words: next - word } : null;
}

const policyTokens = new WeakMap<EntityPolicy, { exclusions: Phrases; context: Phrases }>();
function tokenized(entity: EntityPolicy) {
  let cached = policyTokens.get(entity);
  if (!cached) {
    cached = {
      exclusions: phrasesOf(entity.exclusion_phrases.map(tokensOf)),
      context: phrasesOf(entity.context_terms.map(tokensOf)),
    };
    policyTokens.set(entity, cached);
  }
  return cached;
}

function singleWord(words: readonly string[]) {
  const [only, ...rest] = words;
  return only !== undefined && !rest.length && !DENSE_SCRIPT.test(only) ? only : null;
}

const NAME_GAP = /^[\s'’-]{1,3}$/u;
const CAPITAL = /^[\p{Lu}\p{N}]/u;

function capitalised(text: string, tokens: readonly Token[]) {
  return tokens.every(({ start, end }, at) => {
    const next = tokens[at + 1];
    return (
      CAPITAL.test(text.slice(start, end)) && (!next || NAME_GAP.test(text.slice(end, next.start)))
    );
  });
}

export type Mention = { index: number; end: number; text: string; offset: number };

export function countedMatches(
  aliases: readonly string[],
  text: string,
  entity?: EntityPolicy,
): Mention[] {
  const index = textIndex(text);
  const { tokens } = index;
  type Found = { span: Occurrence; spelling: Spelling; at: { index: number; end: number } };
  const found: Found[] = [];
  let read = 0;
  const writtenSpaced = (start: number, end: number) =>
    entity !== undefined && capitalised(text, tokens.slice(start, end));
  for (const { span, spelling } of occurrences(index, nameIndex(aliases), writtenSpaced)) {
    const first = tokens[span.start],
      last = tokens[span.end - 1];
    if (!first || !last || (spelling.spaced && span.start < read)) continue;
    read = Math.max(read, span.end);
    found.push({ span, spelling, at: { index: first.start, end: last.end } });
  }
  const phrases = entity && tokenized(entity);
  const exclusions = phrases && found.length ? phraseCover(index, phrases.exclusions) : null;
  const context =
    phrases && found.length && entity.mode !== 'always'
      ? phraseCover(index, phrases.context)
      : null;
  const window = policy.audits.analysis.context_window_tokens;
  const counts = ({ span, spelling, at }: Found) => {
    if (index.linked(at.index) || index.linked(at.end - 1)) return false;
    if (!entity) return true;
    if (exclusions?.covers(span)) return false;
    if (entity.mode === 'always') return true;
    const single = singleWord(spelling.words);
    if (entity.common_word && single !== null && !writtenAsBrand(text, at, single)) return false;
    const several = span.end - span.start > 1 && !spelling.spaced;
    return !context || several || context.near(span, window);
  };
  return found.filter(counts).map(({ span, at }) => ({
    ...at,
    text: text.slice(at.index, at.end),
    offset: span.codePoints,
  }));
}

export function namesEntity(
  text: string,
  aliases: readonly string[],
  entity?: EntityPolicy,
): boolean {
  return countedMatches(aliases, text, entity).length > 0;
}

export function namesAlias(text: string, name: string): boolean {
  return namesEntity(text, [name]);
}

export function entityOffset(
  text: string,
  aliases: readonly string[],
  entity?: EntityPolicy,
): number | null {
  return countedMatches(aliases, text, entity)[0]?.offset ?? null;
}

function bareSpellings({ spellings }: SpelledName): SpelledName[] {
  const bare = spellings.flatMap(({ words, dense }) => {
    const rest = words.filter((word) => word !== CONNECTOR);
    return rest.length && rest.length < words.length ? [{ words: rest, dense }] : [];
  });
  return [...Map.groupBy(bare, ({ words }) => words.join(''))].map(([joined, grouped]) =>
    spelled(joined, grouped),
  );
}

const maskIndexes = new WeakMap<readonly string[], NameIndex>();
function maskIndex(aliases: readonly string[]): NameIndex {
  let index = maskIndexes.get(aliases);
  if (!index) {
    index = indexNames(aliases.map(spelledName).flatMap((name) => [name, ...bareSpellings(name)]));
    maskIndexes.set(aliases, index);
  }
  return index;
}

export function withoutAliases(normalizedText: string, aliases: readonly string[]): string {
  const text = indexWords(normalizedText.split(' ').filter(Boolean));
  const kept: string[] = [];
  let named = 0;
  const spans = new Map(
    [...occurrences(text, maskIndex(aliases))].map(({ span }) => [span.start, span.end]),
  );
  for (const [index, word] of text.words.entries()) {
    named = Math.max(named, spans.get(index) ?? 0);
    if (index >= named) kept.push(word);
  }
  return kept.join(' ');
}

export function aliasSuggestions(input: {
  brandName: string;
  aliases: readonly string[];
  domains: readonly string[];
  written?: readonly string[];
}): string[] {
  const names = [input.brandName, ...input.aliases];
  const domains = input.domains.slice(0, policy.audits.analysis.alias_suggestion_domains_max);
  const labels = domains.flatMap((domain) => siteDomain(domain)?.split('.')[0] ?? []);
  const written = writtenNames(input.brandName, input.written ?? []);
  return [...new Set([...written, ...labels])].filter((label) => !namesEntity(label, names));
}
