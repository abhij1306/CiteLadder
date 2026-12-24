import type { AnalyticsSelection } from '@citeladder/contracts/mcp-app';
import { appPolicy } from './config';
import { readResult, readSelection, type PanelResult } from './evidence';
import { attempt, isRecord } from './read';

export type AppState =
  | { kind: 'loading' }
  | { kind: 'shown'; result: PanelResult }
  | { kind: 'failed'; message: string };

const UNAVAILABLE =
  'CiteLadder evidence is unavailable. Ask again, or check the connection and access.';
const TOO_LARGE = 'This evidence is too large to show here. Open it in CiteLadder instead.';
const DISCONNECTED = 'Connect your CiteLadder account to see this evidence.';

function byteSize(value: unknown) {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    return null;
  }
}

const SERVER_RESOLVED = new Set(['audit_id', 'snapshot_id', 'from_at', 'to_at']);

function matches(requested: Partial<AnalyticsSelection>, resolved: AnalyticsSelection) {
  const actual = new Map(Object.entries(resolved));
  return Object.entries(requested).every(([key, expected]) => {
    if (SERVER_RESOLVED.has(key) && expected == null) return true;
    return (actual.get(key) ?? null) === (expected ?? null);
  });
}

function requestedSelection(input: unknown, toolName?: string): Partial<AnalyticsSelection> | null {
  const named = isRecord(input);
  const parsed = attempt(
    readSelection,
    toolName === 'render_site_health' && named ? { ...input, view: 'site_health' } : input,
  );
  if (!parsed) return null;
  if (!toolName && named && input.view === undefined) {
    const { view: _view, ...selection } = parsed;
    return selection;
  }
  return parsed;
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
      const size = byteSize(value);
      if (size === null) return fail(UNAVAILABLE);
      if (size > appPolicy.maxResultBytes) return fail(TOO_LARGE);
      const result = attempt(readResult, value);
      if (!result || (requested && !matches(requested, result.selection))) return fail(UNAVAILABLE);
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
