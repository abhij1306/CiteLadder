import { randomInt } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';

export type RetryPolicy = Readonly<{
  attempts: number;
  base_delay_ms: number;
  max_delay_ms: number;
  within_ms: number;
}>;
type Advice = { retryAfterSeconds?: number };

export function jittered(duration: number) {
  return (duration * randomInt(500, 1001)) / 1000;
}

const NEVER_SENT: ReadonlySet<unknown> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

export function neverSent(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return ('code' in error && NEVER_SENT.has(error.code)) || neverSent(error.cause);
}

function allowedWait(
  advice: Advice,
  policy: RetryPolicy,
  { attempt, elapsed }: { attempt: number; elapsed: number },
) {
  const advised = advice.retryAfterSeconds;
  if (advised !== undefined && advised * 1000 > policy.max_delay_ms) return null;
  const wait =
    advised === undefined
      ? jittered(Math.min(policy.max_delay_ms, policy.base_delay_ms * 2 ** attempt))
      : advised * 1000 + jittered(policy.base_delay_ms);
  return elapsed + wait > policy.within_ms ? null : wait;
}

export async function withRetries<T>(
  work: () => Promise<T>,
  options: {
    policy: RetryPolicy;
    advise: (error: unknown) => Advice | null;
    signal?: AbortSignal;
  },
): Promise<T> {
  const { policy, advise, signal } = options;
  const started = performance.now();
  for (let attempt = 0; ; attempt++) {
    try {
      return await work(); // NOSONAR
    } catch (error) {
      const advice = attempt + 1 < policy.attempts ? advise(error) : null;
      const elapsed = performance.now() - started;
      const wait = advice && allowedWait(advice, policy, { attempt, elapsed });
      if (wait === null) throw error;
      const slept = await setTimeout(wait, true, { signal }).catch(() => false); // NOSONAR
      if (!slept) throw error;
    }
  }
}
