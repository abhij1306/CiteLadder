import { Worker } from 'node:worker_threads';

export class WorkerMemoryLimitError extends Error {
  constructor(memoryMb: number) {
    super(`Computation exceeded its ${memoryMb} MB memory limit`);
    this.name = 'WorkerMemoryLimitError';
  }
}

export const isWorkerOutOfMemory = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 'ERR_WORKER_OUT_OF_MEMORY';

type Limits = { memoryMb: number; signal: AbortSignal };

let running: Promise<unknown> = Promise.resolve();

export function computeOffThread<T>(entry: URL, input: unknown, limits: Limits): Promise<T> {
  const next = running.then(() => computeAlone<T>(entry, input, limits));
  running = next.catch(() => undefined);
  return next;
}

function computeAlone<T>(entry: URL, input: unknown, limits: Limits): Promise<T> {
  limits.signal.throwIfAborted();
  const worker = new Worker(entry, {
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb },
  });
  const stop = () => void worker.terminate();
  limits.signal.addEventListener('abort', stop, { once: true });
  return new Promise<T>((resolve, reject) => {
    worker.postMessage(input);
    worker.once('message', (result: T) => resolve(result));
    worker.once('error', (error: Error) =>
      reject(isWorkerOutOfMemory(error) ? new WorkerMemoryLimitError(limits.memoryMb) : error),
    );
    worker.once('exit', (code) =>
      reject(limits.signal.reason ?? new Error(`Computation thread exited (${code})`)),
    );
  }).finally(() => {
    limits.signal.removeEventListener('abort', stop);
    stop();
  });
}
