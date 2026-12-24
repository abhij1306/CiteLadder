import { policy } from '../config.ts';
import { isInterpretationLimit, readCatalogAsync } from '../site-health/analysis/off-thread.ts';
import { computeOffThread, WorkerMemoryLimitError } from '../workers/compute-thread.ts';
import { bigCommerceHead } from './bigcommerce-catalog.ts';
import { refuse, refuseEmpty, type CatalogItem } from './catalog-rows.ts';
import {
  catalogParts,
  type CatalogFormat,
  type CatalogInput,
  type CatalogOutline,
  type CatalogItems,
  type CatalogRefusal,
  type StoreNamesInput,
  type StoreNamesRead,
} from './catalog-sources.ts';
import { HeldCatalog } from './held-catalog.ts';

type CatalogFile = Readonly<{
  format: CatalogFormat;
  content: string | AsyncIterable<string>;
}>;

const limits = policy.commerce.catalog_read;
const isRefused = (read: unknown): read is CatalogRefusal =>
  typeof read === 'object' && read !== null && 'kind' in read && read.kind === 'refused';
const isLimit = (error: unknown) =>
  isInterpretationLimit(error) ||
  error instanceof WorkerMemoryLimitError ||
  (error instanceof DOMException && error.name === 'TimeoutError');

type ReadInput = CatalogInput | StoreNamesInput;

const readAlone = <Read>(input: ReadInput) =>
  computeOffThread<Read>(new URL('./catalog-thread.ts', import.meta.url), input, {
    memoryMb: limits.memory_mb,
    youngMemoryMb: limits.young_memory_mb,
    timeoutMs: limits.timeout_ms,
  });

async function readWhole<Read>(input: ReadInput): Promise<Read> {
  const reading =
    input.content.length < limits.alone_min_chars
      ? readCatalogAsync<Read | CatalogRefusal>(input)
      : readAlone<Read | CatalogRefusal>(input);
  const read = await reading.catch((error: unknown) => {
    if (isLimit(error))
      refuse('The catalog is too large or too complex to read', 'catalog_too_large');
    throw error;
  });
  return isRefused(read) ? refuse(read.reason, read.code) : read;
}

const headReader = (format: CatalogFormat) => async (head: string) => {
  if (format !== 'bigcommerce') return () => head;
  const { names } = await readWhole<StoreNamesRead>({ detail: 'names', content: `${head}]}` });
  return bigCommerceHead(names);
};

async function readCatalog<Item extends CatalogOutline>(
  { content, ...file }: CatalogFile & Pick<CatalogInput, 'detail'>,
  keep: (items: readonly Item[]) => void,
) {
  let rowsBefore = 0;
  const pieces = typeof content === 'string' ? [content] : content;
  for await (const part of catalogParts(file.format, pieces, headReader(file.format))) {
    const { items } = await readWhole<CatalogItems<Item>>({ ...file, content: part, rowsBefore });
    keep(items);
    rowsBefore += items.length;
  }
  if (!rowsBefore) refuseEmpty();
}

export async function catalogItemsAsync(file: CatalogFile): Promise<HeldCatalog> {
  const catalog = new HeldCatalog();
  await readCatalog<CatalogItem>({ ...file, detail: 'items' }, (items) => catalog.add(items));
  return catalog;
}
export async function catalogOutlineAsync(file: CatalogFile): Promise<CatalogOutline[]> {
  const outline: CatalogOutline[] = [];
  await readCatalog<CatalogOutline>({ ...file, detail: 'outline' }, (items) => {
    for (const item of items) outline.push(item);
  });
  return outline;
}
