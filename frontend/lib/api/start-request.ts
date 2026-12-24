import { apiClient, type ApiRequestOptions } from './client';
import { isRecord } from '@/lib/utils';

const UNANSWERED_KEY_MS = 2 * 60 * 1000;
type Unanswered = Readonly<{ key: string; target: string; shownBefore?: string }> & {
  inFlight: number;
  until: number;
};
const unanswered = new Map<string, Unanswered>();
const newest = new Map<string, string>();

type StartTarget = Readonly<{
  workspaceId?: string | null;
  path: string;
  projectId?: string | null;
}>;

const targetKey = ({ workspaceId, path, projectId }: StartTarget) =>
  JSON.stringify([workspaceId ?? null, path, projectId ?? null]);

export function noteNewestStart(target: StartTarget, shown: string): void {
  const read = targetKey(target);
  newest.set(read, shown);
  for (const [press, { target: started, shownBefore, inFlight }] of unanswered)
    if (!inFlight && started === read && shownBefore !== undefined && shownBefore !== shown)
      unanswered.delete(press);
}

function unansweredStart(press: string, target: string): Unanswered {
  const now = Date.now();
  for (const [other, { until, inFlight }] of unanswered)
    if (!inFlight && until <= now) unanswered.delete(other);
  const kept = unanswered.get(press);
  if (kept) return kept;
  const start: Unanswered = {
    key: globalThis.crypto.randomUUID(),
    inFlight: 0,
    until: now + UNANSWERED_KEY_MS,
    target,
    shownBefore: newest.get(target),
  };
  unanswered.set(press, start);
  return start;
}

export async function postStart<T>(
  path: string,
  body: unknown,
  options?: ApiRequestOptions,
): Promise<T> {
  const press = JSON.stringify([options?.workspaceId ?? null, path, body]);
  const projectId =
    isRecord(body) && typeof body.project_id === 'string' ? body.project_id : undefined;
  const target = targetKey({ workspaceId: options?.workspaceId, path, projectId });
  const start = unansweredStart(press, target);
  start.inFlight += 1;
  try {
    const started = await apiClient.post<T>(path, body, {
      ...options,
      idempotencyKey: start.key,
    });
    if (start.inFlight === 1 && unanswered.get(press) === start) unanswered.delete(press);
    return started;
  } finally {
    start.inFlight -= 1;
    start.until = Date.now() + UNANSWERED_KEY_MS;
  }
}
