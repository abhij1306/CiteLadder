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
const TRAILING = /[.,;:!?*_]+$/u;

export const inLink = (links: readonly AnswerLink[], start: number) =>
  links.some((link) => start >= link.start && start < link.end);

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
  ] as const)
    for (const match of text.matchAll(pattern)) {
      if (inLink(links, match.index)) continue;
      const url = match[0].replace(TRAILING, '');
      links.push({ start: match.index, end: match.index + url.length, url, label: '', kind });
    }
  return links.sort((a, b) => a.start - b.start);
}
