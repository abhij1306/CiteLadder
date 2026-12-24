/**
 * The metering scope every operator-key provider call runs inside. The
 * metering owner opens it; the gateway, the JEV judge and the research and
 * discovery clients refuse a call without it, so a new feature cannot reach a
 * provider unrecorded.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { noteOutsideCall } from '../queue/task-calls.ts';

export type MeterScope = { workspaceId: string; feature: string };
const scope = new AsyncLocalStorage<MeterScope>();

export class UnmeteredCallError extends Error {
  constructor(provider: string) {
    super(`unmetered_${provider}_call`);
  }
}

export function assertMetered(provider: string): MeterScope {
  const current = scope.getStore();
  if (!current) throw new UnmeteredCallError(provider);
  return current;
}

export function runMetered<T>(meter: MeterScope, call: () => Promise<T>): Promise<T> {
  noteOutsideCall();
  return scope.run(meter, call);
}
