import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { catalogItemsAsync } from '../src/commerce/catalog-read.ts';
import { computeOffThread, WorkerMemoryLimitError } from '../src/workers/compute-thread.ts';

const entry = new URL('./compute-thread-entry.ts', import.meta.url);
const limits = () => ({ memoryMb: 64, timeoutMs: 30_000, signal: new AbortController().signal });

it('returns the thread result, and rejects with a memory limit error when the thread outgrows its heap', async () => {
  expect(await computeOffThread(entry, 'echo', limits())).toBe('echo');
  await expect(computeOffThread(entry, 'grow', limits())).rejects.toBeInstanceOf(
    WorkerMemoryLimitError,
  );
});

it('stops the thread and rejects with the abort reason when the signal aborts', async () => {
  const controller = new AbortController();
  const reason = new Error('lease lost');
  const pending = computeOffThread(entry, 'grow', {
    ...limits(),
    memoryMb: 4096,
    signal: controller.signal,
  });
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
});

it('counts the time limit of a computation from its start, not from the queue', async () => {
  const slow = computeOffThread(entry, 'grow', { memoryMb: 4096, timeoutMs: 2500 });
  const queued = computeOffThread(entry, 'echo', { memoryMb: 64, timeoutMs: 2400 });
  await expect(slow).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(await queued).toBe('echo');
});

it('reads a large catalog only after the computation before it has ended', async () => {
  const order: string[] = [];
  const running = computeOffThread(entry, 'grow', { memoryMb: 4096, timeoutMs: 2500 }).catch(() =>
    order.push('computation'),
  );
  const items = await catalogItemsAsync({
    format: 'csv',
    content: `title,brand,link\nShoe,Acme,https://shop.test/shoe${'\n'.repeat(1_000_000)}`,
  });
  order.push('catalog');
  await running;
  expect(order).toEqual(['computation', 'catalog']);
  expect(items.outlines).toHaveLength(1);
});

it('keeps the process running when its workers outgrow their memory, started as the service image starts', async () => {
  const directory = fileURLToPath(new URL('../', import.meta.url));
  const script = await readFile(
    new URL('../../../../scripts/worker-memory-smoke.mjs', import.meta.url),
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name !== 'NODE_OPTIONS'),
  );
  const outcome = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ['--input-type=module', '-'],
      { cwd: directory, env },
      (error, stdout) => (error && !stdout ? reject(error) : resolve(stdout)),
    );
    child.stdin?.end(script);
  });
  expect(JSON.parse(outcome)).toEqual({
    compute: ['finished', 'WorkerMemoryLimitError'],
    interpretation: ['document', 'out_of_memory'],
  });
});
