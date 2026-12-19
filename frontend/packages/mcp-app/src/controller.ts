import { z } from 'zod';
import {
  analyticsResultSchema,
  analyticsSelectionSchema,
  type AnalyticsResult,
  type AnalyticsSelection,
} from '@citeladder/contracts/mcp-app';
import { appPolicy } from './config';

export type AppState =
  | { kind: 'loading' }
  | { kind: 'shown'; result: AnalyticsResult }
  | { kind: 'failed'; message: string };

const UNAVAILABLE =
  'CiteLadder evidence is unavailable. Ask again, or check the connection and access.';
const TOO_LARGE = 'This evidence is too large to show here. Open it in CiteLadder instead.';
const DISCONNECTED = 'Connect your CiteLadder account to see this evidence.';

class ResultSizeError extends Error {}

function bounded(value: unknown): unknown {
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > appPolicy.maxResultBytes)
    throw new ResultSizeError('Result exceeds the display limit');
  return value;
}

function matches(requested: Partial<AnalyticsSelection>, resolved: AnalyticsSelection) {
  const actual = new Map(Object.entries(resolved));
  return Object.entries(requested).every(([key, expected]) => {
    if ((key === 'audit_id' || key === 'snapshot_id') && expected == null) return true;
    return (actual.get(key) ?? null) === (expected ?? null);
  });
}

function requestedSelection(input: unknown, toolName?: string): Partial<AnalyticsSelection> | null {
  const args = z.record(z.string(), z.unknown()).safeParse(input);
  const parsed = analyticsSelectionSchema.safeParse(
    toolName === 'render_site_health' && args.success
      ? { ...args.data, view: 'site_health' }
      : input,
  );
  if (!parsed.success) return null;
  if (!toolName && args.success && args.data.view === undefined) {
    const { view: _view, ...selection } = parsed.data;
    return selection;
  }
  return parsed.data;
}

export function createController() {
  let state: AppState = { kind: 'loading' };
  let accepting = true;
  let requested: Partial<AnalyticsSelection> | null = null;
  const listeners = new Set<() => void>();
  const set = (next: AppState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const fail = (message: string) => {
    accepting = false;
    set({ kind: 'failed', message });
  };
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    begin: (input: unknown, toolName?: string) => {
      requested = requestedSelection(input, toolName);
      accepting = true;
      set({ kind: 'loading' });
    },
    receive: (value: unknown) => {
      if (!accepting) return;
      let result: AnalyticsResult;
      try {
        result = analyticsResultSchema.parse(bounded(value));
        if (requested && !matches(requested, result.selection))
          throw new Error('Result does not match the requested selection');
      } catch (error) {
        fail(error instanceof ResultSizeError ? TOO_LARGE : UNAVAILABLE);
        return;
      }
      accepting = false;
      set({ kind: 'shown', result });
    },
    failHostRead: () => {
      if (accepting) fail(UNAVAILABLE);
    },
    disconnect: () => fail(DISCONNECTED),
  };
}
export type Controller = ReturnType<typeof createController>;
