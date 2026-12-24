import type { Inner, Root } from './silent-runs.ts';

type Node = Root['children'][number] | Inner;

const span = (value: unknown) => Number.parseInt(String(value), 10) || 1;

function writtenSpans({ rowSpan, colSpan }: Record<string, unknown>) {
  const rows = span(rowSpan);
  return { rows, columns: rows > 0 ? span(colSpan) : 1 };
}

const LINKED_ROWS = 10;
const LINKS = new Set(['a', 'del', 's', 'strike']);

function tableRows(table: Node) {
  const rows: { columns: number; covered: { rows: number; columns: number }[] }[] = [];
  const pending = 'children' in table ? table.children.toReversed() : [];
  while (pending.length) {
    const node = pending.pop();
    if (node?.type !== 'element' || node.tagName === 'table') continue;
    if (node.tagName === 'tr') rows.push({ columns: 0, covered: [] });
    if (node.tagName !== 'td' && node.tagName !== 'th') {
      for (const child of node.children.toReversed()) pending.push(child);
      continue;
    }
    const cell = writtenSpans(node.properties);
    const row = rows.at(-1);
    if (row) row.columns += Math.max(1, cell.columns);
    if (cell.rows > 1 && cell.columns > 0) row?.covered.push(cell);
  }
  return rows;
}

function tableCells(table: Node, linked: boolean): number {
  const rows = tableRows(table);
  const ended = new Array<number>(rows.length + 1).fill(0);
  let covering = 0;
  let columns = 0;
  for (const [at, row] of rows.entries()) {
    covering -= ended[at] ?? 0;
    columns = Math.max(columns, row.columns + covering);
    for (const cell of row.covered) {
      covering += cell.columns;
      const end = Math.min(rows.length, at + cell.rows);
      ended[end] = (ended[end] ?? 0) + cell.columns;
    }
  }
  const cells = rows.length * columns;
  return linked ? Math.max(Math.min(rows.length, 2) * columns, cells / LINKED_ROWS) : cells;
}

export function writtenTableCells(tree: Root, skipped: ReadonlySet<string>): number {
  const pending = tree.children.map((node: Node) => ({ node, linked: false }));
  let cells = 0;
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { node, linked } = next;
    if (node.type !== 'element' || skipped.has(node.tagName)) continue;
    if (node.tagName === 'table') cells += tableCells(node, linked);
    else
      for (const child of node.children)
        pending.push({ node: child, linked: linked || LINKS.has(node.tagName) });
  }
  return cells;
}
