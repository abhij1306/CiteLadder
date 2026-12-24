import { Worker } from 'node:worker_threads';

export class WorkerMemoryLimitError extends Error {
  constructor(limit: string) {
    super(`Computation exceeded its ${limit} limit`);
    this.name = 'WorkerMemoryLimitError';
  }
}

export const isWorkerOutOfMemory = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 'ERR_WORKER_OUT_OF_MEMORY';

type Limits = {
  memoryMb: number;
  youngMemoryMb?: number;
  timeoutMs: number;
  signal?: AbortSignal;
};

let running: Promise<unknown> = Promise.resolve();

export function computeOffThread<T>(entry: URL, input: unknown, limits: Limits): Promise<T> {
  const next = running.then(() => computeAlone<T>(entry, input, limits));
  running = next.catch(() => undefined);
  return next;
}

function computeAlone<T>(entry: URL, input: unknown, limits: Limits): Promise<T> {
  limits.signal?.throwIfAborted();
  const signal = AbortSignal.any([
    AbortSignal.timeout(limits.timeoutMs),
    ...(limits.signal ? [limits.signal] : []),
  ]);
  const worker = new Worker(entry, {
    execArgv: [],
    resourceLimits: {
      maxOldGenerationSizeMb: limits.memoryMb,
      ...(limits.youngMemoryMb && { maxYoungGenerationSizeMb: limits.youngMemoryMb }),
    },
  });
  const stop = () => void worker.terminate();
  signal.addEventListener('abort', stop, { once: true });
  return new Promise<T>((resolve, reject) => {
    worker.postMessage(input);
    worker.once('message', (result: T) => resolve(result));
    worker.once('error', (error: Error) =>
      reject(
        isWorkerOutOfMemory(error)
          ? new WorkerMemoryLimitError(`${limits.memoryMb} MB memory`)
          : error,
      ),
    );
    worker.once('exit', (code) =>
      reject(signal.reason ?? new Error(`Computation thread exited (${code})`)),
    );
  }).finally(() => {
    signal.removeEventListener('abort', stop);
    stop();
  });
}
