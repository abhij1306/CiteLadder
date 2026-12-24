import { spreadsheetText } from '@citeladder/contracts/spreadsheet-text';
import { ApiError } from '../errors.ts';
import { getLogger } from '../logging.ts';

const logger = getLogger('api.table_export');

export function assertExportBound(count: number, max: number, advice = 'narrow the filters') {
  if (count > max) throw new ApiError(422, `Export exceeds configured bound; ${advice}`);
}

export async function* keysetBatches<T>({
  read,
  size,
  max,
}: {
  read: (after: T | undefined, take: number) => Promise<T[]>;
  size: number;
  max: number;
}): AsyncGenerator<T[]> {
  let after: T | undefined,
    total = 0;
  for (;;) {
    const rows = await read(after, size);
    total += rows.length;
    if (total > max) throw new ApiError(422, 'Export exceeds configured bound; narrow the filters');
    if (rows.length) yield rows;
    after = rows.at(-1);
    if (rows.length < size || !after) return;
  }
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value as string | number);
}

const cell = (value: unknown): string => spreadsheetText(cellText(value));

export function csvLine(columns: readonly string[], item: Record<string, unknown>): string {
  const quote = (text: string) =>
    /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  return columns.map((c) => quote(cell(item[c]))).join(',') + '\r\n';
}

const csvLines = (columns: readonly string[], items: readonly Record<string, unknown>[]) =>
  items.map((item) => csvLine(columns, item)).join('');

export function tableCsv(columns: readonly string[], items: Record<string, unknown>[]): string {
  return columns.join(',') + '\r\n' + csvLines(columns, items);
}

type Batches = AsyncIterable<Record<string, unknown>[]> | Iterable<Record<string, unknown>[]>;

export function csvStream(
  filename: string,
  columns: readonly string[],
  batches: Batches,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder(),
    iterator =
      Symbol.asyncIterator in batches
        ? batches[Symbol.asyncIterator]()
        : batches[Symbol.iterator]();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(columns.join(',') + '\r\n'));
    },
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(csvLines(columns, next.value)));
      } catch (error) {
        logger.exception('table_export_failed', error, { filename });
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

function csvResponse(filename: string, body: ReadableStream<Uint8Array>) {
  return new Response(body, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
    },
  });
}

export function csvDownload(filename: string, columns: readonly string[], batches: Batches) {
  return csvResponse(filename, csvStream(filename, columns, batches));
}

export async function csvSnapshotDownload<T>(
  filename: string,
  columns: Readonly<Record<string, (row: T) => unknown>>,
  readAll: (each: (rows: readonly T[]) => void) => Promise<void>,
) {
  const entries = Object.entries(columns);
  const names = entries.map(([name]) => name);
  const encoder = new TextEncoder();
  const chunks = [encoder.encode(tableCsv(names, []))];
  await readAll((rows) => {
    const cells = rows.map((row) =>
      Object.fromEntries(entries.map(([name, valueOf]) => [name, valueOf(row)])),
    );
    chunks.push(encoder.encode(csvLines(names, cells)));
  });
  return csvResponse(filename, ReadableStream.from(chunks));
}

export function tableMarkdown(
  title: string,
  columns: readonly string[],
  items: Record<string, unknown>[],
): string {
  const escape = (value: unknown) =>
    cell(value)
      .replaceAll(/[\\|]/gu, String.raw`\$&`)
      .replaceAll(/[\r\n]/gu, ' ');
  return [
    `# ${title}`,
    '',
    `| ${columns.join(' | ')} |`,
    `|${columns.map(() => '---').join('|')}|`,
    ...items.map((item) => `| ${columns.map((c) => escape(item[c])).join(' | ')} |`),
    '',
  ].join('\n');
}
