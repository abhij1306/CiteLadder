import { countsAnywhere, namesEntity, normalizeAlias, type EntityPolicy } from './aliases.ts';

const TABLE_ROW = /^\s*\|(.*)\|\s*$/;
const TABLE_RULE = /^[\s|:-]+$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s(.+)$/;
const LABEL_END = /\s*:|\s+[-–—]\s/u;

const plain = (cell: string) => cell.replaceAll(/[*_`]/g, '').trim();
const firstCell = (row: string) => plain(row.split('|')[0] ?? '');
const leadingLabel = (item: string) => plain(plain(item).split(LABEL_END)[0] ?? '');

function lineKind(line: string): 'table' | 'list' | null {
  if (TABLE_ROW.test(line)) return 'table';
  return LIST_ITEM.test(line) ? 'list' : null;
}

function label(line: string, kind: 'table' | 'list') {
  if (kind === 'list') return leadingLabel(LIST_ITEM.exec(line)?.[1] ?? '');
  const row = TABLE_ROW.exec(line)?.[1] ?? '';
  return TABLE_RULE.test(row) ? '' : firstCell(row);
}

function structuredGroups(answer: string): string[][] {
  const groups: string[][] = [];
  let open: 'table' | 'list' | null = null;
  let labels: string[] = [];
  for (const line of answer.split('\n')) {
    const kind = lineKind(line);
    if (!kind) {
      if (line.trim()) open = null;
      continue;
    }
    if (open !== kind) {
      open = kind;
      labels = [];
      groups.push(labels);
    }
    const text = label(line, kind);
    if (text) labels.push(text);
  }
  return groups;
}

export function answerMatching(
  answer: string,
  aliases: readonly string[],
  entity: EntityPolicy | undefined,
): EntityPolicy | undefined {
  if (!entity || countsAnywhere(entity) || entity.mode === 'always') return entity;
  const names = new Set(aliases.map(normalizeAlias));
  const listedBesidePeer = structuredGroups(answer).some(
    (labels) =>
      labels.some((text) => names.has(normalizeAlias(text))) &&
      labels.some(
        (text) => !names.has(normalizeAlias(text)) && namesEntity(text, entity.context_terms),
      ),
  );
  return listedBesidePeer ? { ...entity, mode: 'always' } : entity;
}
