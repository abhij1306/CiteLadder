export type NonEmpty<T> = readonly [T, ...T[]];

export function isNonEmpty<T>(items: readonly T[]): items is NonEmpty<T> {
  return items.length > 0;
}

export function lastOf<T>(items: NonEmpty<T>): T {
  return items.reduce((_, item) => item);
}

export function firstOf<T>(items: readonly T[], what: string): T {
  if (!isNonEmpty(items)) throw new Error(`Expected ${what}`);
  return items[0];
}

export function onlyOf<T>(items: Iterable<T>): T | undefined {
  let only: T | undefined;
  let seen = 0;
  for (const item of items) {
    if (++seen > 1) return undefined;
    only = item;
  }
  return only;
}

export function groupBy<T, K>(rows: Iterable<T>, key: (row: T) => K): Map<K, [T, ...T[]]> {
  const groups = new Map<K, [T, ...T[]]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

export function jaccard<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): number {
  const union = new Set([...a, ...b]).size;
  if (!union) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return shared / union;
}

function settled<Result>(work: Promise<Result>): Promise<PromiseSettledResult<Result>> {
  return work.then(
    (value) => ({ status: 'fulfilled' as const, value }),
    (reason: unknown) => ({ status: 'rejected' as const, reason }),
  );
}

export async function pooled<Item, Result>(
  items: readonly Item[],
  work: (item: Item) => Promise<Result>,
  { concurrency, done = () => false }: Readonly<{ concurrency: number; done?: () => boolean }>,
): Promise<(PromiseSettledResult<Result> | undefined)[]> {
  const results: (PromiseSettledResult<Result> | undefined)[] = Array.from({
    length: items.length,
  });
  const queue = items.entries();
  const lane = async () => {
    while (!done()) {
      const next = queue.next();
      if (next.done) return;
      const [index, item] = next.value;
      results[index] = await settled(work(item)); // NOSONAR
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, lane));
  return results;
}

const ID_CHUNK = 5000;

export function chunksOf<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let at = 0; at < items.length; at += size) chunks.push(items.slice(at, at + size));
  return chunks;
}

export async function chunked<T>(
  ids: readonly string[],
  read: (chunk: string[]) => Promise<T[]>,
): Promise<T[]> {
  return (await Promise.all(chunksOf(ids, ID_CHUNK).map(read))).flat();
}

export function remembered<Value>(limit: number, compute: (key: string) => Value) {
  const kept = new Map<string, Value>();
  return (key: string): Value => {
    const known = kept.get(key);
    if (known !== undefined) return known;
    const value = compute(key);
    const oldest = kept.keys().next();
    if (kept.size >= limit && !oldest.done) kept.delete(oldest.value);
    kept.set(key, value);
    return value;
  };
}
