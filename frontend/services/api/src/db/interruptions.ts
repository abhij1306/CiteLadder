import { setTimeout as sleep } from 'node:timers/promises';
import type { QueryExecutor } from 'kysely';

import { databaseInterruption } from '../config/execution.ts';
import { failureFacts, getLogger } from '../logging.ts';
import { isConnectionInterrupted } from './errors.ts';

type Clock = {
  now: () => number;
  random: () => number;
  pause: (ms: number, signal?: AbortSignal) => Promise<unknown>;
};
const systemClock: Clock = {
  now: () => performance.now(),
  random: Math.random,
  pause: (ms, signal) => sleep(ms, undefined, { signal }).catch(() => undefined),
};

export type Outage = { since: number; last: number };
export const noOutage = (): Outage => ({ since: 0, last: Number.NEGATIVE_INFINITY });

type RetryOptions = {
  signal?: AbortSignal;
  budgetMs?: number;
  maxDelayMs?: number;
  passes?: (error: unknown) => boolean;
  outage?: Outage;
  clock?: Clock;
};

export const jittered = (ms: number, random: () => number = Math.random) =>
  Math.round(ms * (0.5 + random() / 2));

export async function throughInterruption<T>(
  work: () => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const { signal, passes = isConnectionInterrupted, outage = noOutage() } = options;
  const { budgetMs, maxDelayMs, clock } = {
    budgetMs: options.budgetMs ?? databaseInterruption.budgetMs,
    maxDelayMs: options.maxDelayMs ?? databaseInterruption.maxDelayMs,
    clock: options.clock ?? systemClock,
  };
  const until = clock.now() + budgetMs;
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await work(); // NOSONAR
      outage.last = Number.NEGATIVE_INFINITY;
      return result;
    } catch (error) {
      if (!passes(error)) throw error;
      const now = clock.now();
      if (now - outage.last > databaseInterruption.quietMs) outage.since = now;
      outage.last = now;
      const ceiling = databaseInterruption.baseDelayMs * 2 ** attempt;
      const wait = jittered(Math.min(maxDelayMs, ceiling), clock.random);
      if (signal?.aborted || now + wait >= Math.min(until, outage.since + budgetMs)) throw error;
      getLogger('db').info('database_interruption_retry', {
        attempt: attempt + 1,
        wait_ms: wait,
        ...failureFacts(error),
      });
      await clock.pause(wait, signal); // NOSONAR
      if (signal?.aborted) throw error;
    }
  }
}

type RetrySpan = { min: number; max: number };
export type Lasting = { since: Date; at: Date };

export function widenedRetrySeconds({ since, at }: Lasting, { min, max }: RetrySpan) {
  const lasted = Math.max(0, at.getTime() - since.getTime()) / 1000;
  return Math.max(min, Math.min(max, lasted / 2));
}

const lastFault = new Map<string, number>();

export function firstOfOutage(kind: string, now = Date.now()): boolean {
  const last = lastFault.get(kind);
  lastFault.set(kind, now);
  return last === undefined || now - last > databaseInterruption.outageQuietSeconds * 1000;
}

const READ = /^\s*(?:select|with)\b/iu;
const EFFECT =
  /\b(?:insert|update|delete|merge|into|nextval|setval|set_config|pg_\w+|lo_\w+|dblink\w*)\b/iu;

export const isRepeatableRead = (statement: string) =>
  READ.test(statement) && !EFFECT.test(statement);

export function retryInterruptedReads<E extends QueryExecutor>(executor: E, outage: Outage): E {
  const execute = executor.executeQuery.bind(executor);
  const extend = executor.withPlugin.bind(executor);
  executor.executeQuery = (query, options) =>
    isRepeatableRead(query.sql)
      ? throughInterruption(() => execute(query, options), { signal: options?.signal, outage })
      : execute(query, options);
  executor.withPlugin = (plugin) => retryInterruptedReads(extend(plugin), outage);
  return executor;
}
