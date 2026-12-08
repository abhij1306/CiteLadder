import { expect, it } from 'vitest';
import { computeOffThread, WorkerMemoryLimitError } from '../src/workers/compute-thread.ts';

const entry = new URL('./compute-thread-entry.ts', import.meta.url);
const limits = () => ({ memoryMb: 64, signal: new AbortController().signal });

it('returns the thread result, and rejects with a memory limit error when the thread outgrows its heap', async () => {
  expect(await computeOffThread(entry, 'echo', limits())).toBe('echo');
  await expect(computeOffThread(entry, 'grow', limits())).rejects.toBeInstanceOf(
    WorkerMemoryLimitError,
  );
});

it('stops the thread and rejects with the abort reason when the signal aborts', async () => {
  const controller = new AbortController();
  const reason = new Error('lease lost');
  const pending = computeOffThread(entry, 'grow', { memoryMb: 4096, signal: controller.signal });
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
});
