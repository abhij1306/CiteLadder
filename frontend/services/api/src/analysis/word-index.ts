export type WordIndex = {
  words: readonly string[];
  joined: string;
  offsets: readonly number[];
  hashes: readonly number[];
  codePoints: readonly number[];
};
const HASH_BASE = 1_000_003;
const int32 = (value: number) => Math.imul(value, 1);
export function hashOf(text: string, seed = 0): number {
  let hash = seed;
  for (let at = 0; at < text.length; at++)
    hash = (Math.imul(hash, HASH_BASE) + text.charCodeAt(at)) | 0;
  return hash;
}
export function hashScale(length: number): number {
  let scale = 1;
  for (let at = 0; at < length; at++) scale = Math.imul(scale, HASH_BASE);
  return scale;
}

export function spanHash(
  { hashes }: WordIndex,
  span: Readonly<{ start: number; end: number }>,
  scale: number,
): number {
  return int32((hashes[span.end] ?? 0) - Math.imul(hashes[span.start] ?? 0, scale));
}

export function indexWords(words: readonly string[]): WordIndex {
  const offsets = [0];
  const hashes = [0];
  const codePoints: number[] = [];
  let offset = 0;
  let hash = 0;
  let counted = 0;
  for (const word of words) {
    codePoints.push(counted);
    offset += word.length;
    hash = hashOf(word, hash);
    counted += Array.from(word).length + 1;
    offsets.push(offset);
    hashes.push(hash);
  }
  return { words, joined: words.join(''), offsets, hashes, codePoints };
}
