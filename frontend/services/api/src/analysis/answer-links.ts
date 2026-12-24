import { stripTrailing } from '../text-order.ts';

export type AnswerLink = {
  start: number;
  end: number;
  url: string;
  label: string;
  kind: 'markdown' | 'image' | 'bare' | 'host_path';
};

const URL_CHARS = String.raw`(?:[^\s<>()[\]"'\x60]|\([^\s<>()[\]"'\x60]*\))`;
const MARKDOWN = /(!?)\[([^[\]\n]*)\]\(\s*<?((?:[^\s()<>]|\([^\s()<>]*\))+)/gu;
const BARE = new RegExp(String.raw`\b(?:https?:\/\/|www\.)${URL_CHARS}+`, 'giu');
const HOST_PATH = new RegExp(
  String.raw`(?<![\p{L}\p{N}@./-])(?:[\p{L}\p{N}-]+\.)+[a-z]{2,}\/${URL_CHARS}*`,
  'giu',
);
const TRAILING = '.,;:!?*_';

function lastAtOrBefore(ascending: readonly number[], value: number): number {
  let low = 0;
  let high = ascending.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((ascending[middle] ?? Infinity) <= value) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

export function linkCover(links: readonly AnswerLink[]): (at: number) => boolean {
  const starts = links.map((link) => link.start);
  let furthest = 0;
  const reach = links.map((link) => (furthest = Math.max(furthest, link.end)));
  return (at) => at < (reach[lastAtOrBefore(starts, at)] ?? 0);
}

export function answerLinks(text: string): AnswerLink[] {
  const links: AnswerLink[] = [];
  for (const match of text.matchAll(MARKDOWN)) {
    const [whole, bang, label = '', url = ''] = match;
    const start = match.index + whole.length - url.length;
    links.push({ start, end: start + url.length, url, label, kind: bang ? 'image' : 'markdown' });
  }
  for (const [pattern, kind] of [
    [BARE, 'bare'],
    [HOST_PATH, 'host_path'],
  ] as const) {
    const covered = linkCover(links);
    for (const match of text.matchAll(pattern)) {
      if (covered(match.index)) continue;
      const url = stripTrailing(match[0], TRAILING);
      links.push({ start: match.index, end: match.index + url.length, url, label: '', kind });
    }
    links.sort((a, b) => a.start - b.start);
  }
  return links;
}
