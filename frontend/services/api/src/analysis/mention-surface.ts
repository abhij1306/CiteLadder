import { policy } from '../config.ts';
import { stripTrailing } from '../text-order.ts';

const FUNCTION_WORDS = new Set(policy.prompts.binding.stopwords);
const OWN_DOMAIN = /^\.[a-z]{2,}(?:\.[a-z]{2,})?(?![\p{L}\p{N}_-])/u;
const HYPHEN_TAIL = /[\p{L}\p{N}]-$/u;
const MARKUP_LEAD = ' \t*_~`"\'“‘([#>';
const BLOCK_START = /(?:^|[\n.!?:|]|(?:^|\n)[ \t]*(?:[-+*]|\d+[.)]))$/u;
const CONTINUES = [
  /^['’]s(?![\p{L}\p{N}])/u,
  /^\]\(/u,
  /^[*_~\x60"”’)\]]*[ \t]+[*_~\x60"“‘([]*[\p{Lu}\p{N}]/u,
  /^[*_~\x60"”’)\]]*[ \t]*(?:[:|–—]|-\s|\n|$)/u,
];
const REACH = 80;

const uncased = (value: string) => value.toLowerCase() === value.toUpperCase();

export function writtenAsBrand(text: string, span: { index: number; end: number }, word: string) {
  const before = text.slice(Math.max(0, span.index - REACH), span.index);
  const after = text.slice(span.end, span.end + REACH);
  const surface = text.slice(span.index, span.end);
  if (HYPHEN_TAIL.test(before)) return false;
  if (OWN_DOMAIN.test(after)) return true;
  if (!uncased(surface) && !/^\p{Lu}/u.test(surface)) return false;
  if (!FUNCTION_WORDS.has(word)) return true;
  const atStart = BLOCK_START.test(stripTrailing(before, MARKUP_LEAD));
  return !atStart || CONTINUES.some((pattern) => pattern.test(after));
}
