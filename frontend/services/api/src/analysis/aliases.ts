import { policy } from '../config.ts';
import { casefold } from '../casefold.ts';
import { answerLinks, inLink } from './answer-links.ts';
import { siteDomain } from './domains.ts';
import type { EntityPolicy } from './entity-matching.ts';
import { writtenAsBrand } from './mention-surface.ts';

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

const TOKEN_CACHE_MAX = 16;
const tokenCache = new Map<string, Token[]>();
function textTokens(text: string): Token[] {
  const cached = tokenCache.get(text);
  if (cached) return cached;
  const tokens = [...text.matchAll(RAW_WORD)].flatMap((match) => wordTokens(match[0], match.index));
  const oldest = tokenCache.keys().next();
  if (tokenCache.size >= TOKEN_CACHE_MAX && !oldest.done) tokenCache.delete(oldest.value);
  tokenCache.set(text, tokens);
  return tokens;
}

type Occurrence = { start: number; end: number; codePoints: number };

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

function* occurrences(tokens: readonly string[], words: readonly string[]): Generator<Occurrence> {
  let codePoints = 0;
  for (const [start, token] of tokens.entries()) {
    const end = runEnd(tokens, start, words);
    if (end !== null) yield { start, end, codePoints };
    codePoints += Array.from(token).length + 1;
  }
}

const policyTokens = new WeakMap<EntityPolicy, { exclusions: string[][]; context: string[][] }>();
function tokenized(entity: EntityPolicy) {
  let cached = policyTokens.get(entity);
  if (!cached) {
    const phrases = (values: readonly string[]) =>
      values.map(tokensOf).filter((words) => words.length);
    cached = {
      exclusions: phrases(entity.exclusion_phrases),
      context: phrases(entity.context_terms),
    };
    policyTokens.set(entity, cached);
  }
  return cached;
}

const phraseAt = (tokens: readonly string[], words: readonly string[], index: number) =>
  index >= 0 && words.every((word, offset) => tokens[index + offset] === word);

function singleWord(words: readonly string[]) {
  const [only, ...rest] = words;
  return only !== undefined && !rest.length && !DENSE_SCRIPT.test(only) ? only : null;
}

function excluded(tokens: readonly string[], span: Occurrence, phrases: readonly string[][]) {
  return phrases.some((words) => {
    for (let index = span.end - words.length; index <= span.start; index++)
      if (phraseAt(tokens, words, index)) return true;
    return false;
  });
}

function nearContext(tokens: readonly string[], span: Occurrence, phrases: readonly string[][]) {
  const window = policy.audits.analysis.context_window_tokens;
  const low = Math.max(0, span.start - window),
    high = Math.min(tokens.length, span.end + window);
  return phrases.some((words) => {
    for (let index = low; index + words.length <= high; index++) {
      const outside = index + words.length <= span.start || index >= span.end;
      if (outside && phraseAt(tokens, words, index)) return true;
    }
    return false;
  });
}

export type Mention = { index: number; end: number; text: string; offset: number };

export function countedMatches(
  aliases: readonly string[],
  text: string,
  entity?: EntityPolicy,
): Mention[] {
  const tokens = textTokens(text);
  const words = tokens.map((token) => token.word);
  const links = answerLinks(text);
  type Found = { span: Occurrence; spelling: string[]; at: { index: number; end: number } };
  const found = new Map<number, Found>();
  for (const spelling of aliases.flatMap(aliasSpellings))
    for (const span of occurrences(words, spelling)) {
      const known = found.get(span.start);
      const first = tokens[span.start],
        last = tokens[span.end - 1];
      if (first && last && (!known || known.span.end < span.end))
        found.set(span.start, { span, spelling, at: { index: first.start, end: last.end } });
    }
  const counts = ({ span, spelling, at }: Found) => {
    if (inLink(links, at.index) || inLink(links, at.end - 1)) return false;
    if (!entity) return true;
    const { exclusions, context } = tokenized(entity);
    if (excluded(words, span, exclusions)) return false;
    if (entity.mode === 'always') return true;
    const single = singleWord(spelling);
    if (entity.common_word && single !== null && !writtenAsBrand(text, at, single)) return false;
    return !context.length || span.end - span.start > 1 || nearContext(words, span, context);
  };
  return [...found.values()]
    .sort((a, b) => a.span.start - b.span.start)
    .filter(counts)
    .map(({ span, at }) => ({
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

export function withoutAliases(normalizedText: string, aliases: readonly string[]): string {
  const tokens = normalizedText.split(' ').filter(Boolean);
  const named = new Set<number>();
  const spellings = aliases.flatMap(aliasSpellings).flatMap((words) => {
    const bare = words.filter((word) => word !== CONNECTOR);
    return bare.length && bare.length < words.length ? [words, bare] : [words];
  });
  for (const words of spellings)
    for (const found of occurrences(tokens, words))
      for (let index = found.start; index < found.end; index++) named.add(index);
  return tokens.filter((_, index) => !named.has(index)).join(' ');
}

export function aliasSuggestions(input: {
  brandName: string;
  aliases: readonly string[];
  domains: readonly string[];
}): string[] {
  const names = [input.brandName, ...input.aliases];
  const labels = input.domains.flatMap((domain) => siteDomain(domain)?.split('.')[0] ?? []);
  return [...new Set(labels)].filter((label) => !namesEntity(label, names));
}
