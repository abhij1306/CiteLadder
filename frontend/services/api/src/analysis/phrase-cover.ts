import { hashOf, hashScale, spanHash, type WordIndex } from './word-index.ts';

type Phrase = { words: readonly string[]; length: number; hash: number; scale: number };
export type Phrases = ReadonlyMap<string, readonly Phrase[]>;
type Span = Readonly<{ start: number; end: number }>;

export type PhraseCover = {
  covers: (span: Span) => boolean;
  near: (span: Span, window: number) => boolean;
};

export function phrasesOf(phrases: readonly (readonly string[])[]): Phrases {
  const distinct = new Map(phrases.map((words) => [words.join(' '), words]));
  distinct.delete('');
  return Map.groupBy(
    [...distinct.values()].map((words) => {
      const joined = words.join('');
      return {
        words,
        length: joined.length,
        hash: hashOf(joined),
        scale: hashScale(joined.length),
      };
    }),
    ({ words }) => words[0] ?? '',
  );
}

function startsAt(text: WordIndex, start: number, phrase: Phrase): boolean {
  const end = start + phrase.words.length;
  if ((text.offsets[end] ?? Number.NaN) - (text.offsets[start] ?? 0) !== phrase.length)
    return false;
  return (
    spanHash(text, { start, end }, phrase.scale) === phrase.hash &&
    phrase.words.every((word, at) => text.words[start + at] === word)
  );
}

function raise(row: Int32Array, at: number, value = -1) {
  row[at] = Math.max(row[at] ?? -1, value);
}

function lower(row: Int32Array, at: number, value = Infinity) {
  row[at] = Math.min(row[at] ?? Infinity, value);
}

export function phraseCover(text: WordIndex, phrases: Phrases): PhraseCover | null {
  if (!phrases.size) return null;
  const size = text.words.length + 1;
  const furthestEnd = new Int32Array(size).fill(-1);
  const latestStart = new Int32Array(size).fill(-1);
  const nearestEnd = new Int32Array(size).fill(size);
  for (const [start, word] of text.words.entries())
    for (const phrase of phrases.get(word) ?? []) {
      if (!startsAt(text, start, phrase)) continue;
      const end = start + phrase.words.length;
      raise(furthestEnd, start, end);
      raise(latestStart, end, start);
      lower(nearestEnd, start, end);
    }
  for (let at = 1; at < size; at++) {
    raise(furthestEnd, at, furthestEnd[at - 1]);
    raise(latestStart, at, latestStart[at - 1]);
  }
  for (let at = size - 2; at >= 0; at--) lower(nearestEnd, at, nearestEnd[at + 1]);
  return {
    covers: ({ start, end }) => (furthestEnd[start] ?? -1) >= end,
    near: ({ start, end }, window) =>
      (latestStart[start] ?? -1) >= Math.max(0, start - window) ||
      (nearestEnd[end] ?? size) <= Math.min(size - 1, end + window),
  };
}
