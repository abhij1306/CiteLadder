import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, type UUID } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';

import { databaseInterruption } from '../config/execution.ts';
import { causedByOwnFault } from '../db/errors.ts';
import { widenedRetrySeconds, type Lasting } from '../db/interruptions.ts';

type TaskCalls = { taskId: string; started: boolean; repeats: Map<string, number> };
const running = new AsyncLocalStorage<TaskCalls>();

export function withTaskCalls<T>(taskId: string, run: () => Promise<T>): Promise<T> {
  return running.run({ taskId, started: false, repeats: new Map() }, run);
}

export function noteOutsideCall() {
  const calls = running.getStore();
  if (calls) calls.started = true;
}
subscribe('undici:request:create', noteOutsideCall);

export function taskChargeIds(content: string): ((round: number) => UUID) | null {
  const calls = running.getStore();
  if (!calls) return null;
  const digest = createHash('sha256').update(content).digest('hex');
  const repeat = calls.repeats.get(digest) ?? 0;
  calls.repeats.set(digest, repeat + 1);
  return (round) => {
    const key = [calls.taskId, digest, repeat, round].join(':');
    const hex = createHash('sha256').update(key).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  };
}

export function uncountedRetrySeconds({ since, at }: Lasting): number | null {
  const { uncountedTaskSeconds, taskParkSeconds, uncountedRetryMaxSeconds } = databaseInterruption;
  if (running.getStore()?.started !== false) return null;
  if (at.getTime() - since.getTime() >= uncountedTaskSeconds * 1000) return null;
  return widenedRetrySeconds(
    { since, at },
    { min: taskParkSeconds, max: uncountedRetryMaxSeconds },
  );
}

export function databaseFaultRetrySeconds(error: unknown, lasting: Lasting) {
  return causedByOwnFault(error) ? uncountedRetrySeconds(lasting) : null;
}
