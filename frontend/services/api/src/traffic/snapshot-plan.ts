import { policy } from '../config.ts';
import { addDays } from '../calendar-days.ts';
import { groupBy, type NonEmpty } from '../lists.ts';
import { lastSyncedStart, type LastSynced } from './last-synced.ts';

const p = policy.traffic;
export type TargetWindow = {
  start: string;
  end: string;
  grain: string;
  preset: number | null;
  verifies: boolean;
};
type PersistedWindow = { start: string; end: string; granularity: string };

function presetTargets(anchor: string): TargetWindow[] {
  return p.PERFORMANCE_SNAPSHOT_WINDOW_DAYS.flatMap((days) =>
    p.TRAFFIC_SNAPSHOT_GRANULARITIES.map((grain) => ({
      start: addDays(anchor, -(days - 1)),
      end: anchor,
      grain,
      preset: days,
      verifies: false,
    })),
  );
}

function lastSyncedTargets(
  planned: readonly TargetWindow[],
  lastSynced: LastSynced | null,
): TargetWindow[] {
  if (!lastSynced) return [];
  const [start, end] = lastSynced.window;
  return p.TRAFFIC_SNAPSHOT_GRANULARITIES.filter(
    (grain) => !planned.some((t) => t.start === start && t.end === end && t.grain === grain),
  ).map((grain) => ({ start, end, grain, preset: null, verifies: false }));
}

function isGeneration(lastSynced: LastSynced | null, window: PersistedWindow) {
  return lastSynced !== null && window.start === lastSyncedStart(lastSynced.earliest, window.end);
}

export function planTargets(input: {
  displayOnly: boolean;
  windowStart: string;
  windowEnd: string;
  anchor: string | null;
  lastSynced: LastSynced | null;
  existing: readonly string[];
  overlapping: readonly PersistedWindow[];
}) {
  const targets: TargetWindow[] = p.TRAFFIC_SNAPSHOT_GRANULARITIES.filter(
    (grain) => !input.existing.includes(grain),
  ).map((grain) => ({
    start: input.windowStart,
    end: input.windowEnd,
    grain,
    preset: null,
    verifies: !input.displayOnly && grain === p.TRAFFIC_DEFAULT_GRANULARITY,
  }));
  if (!input.displayOnly && input.anchor) targets.push(...presetTargets(input.anchor));
  targets.push(...lastSyncedTargets(targets, input.lastSynced));
  const add = (target: TargetWindow) => targets.push(target);
  const demandEnd = input.anchor ?? input.windowEnd;
  const demandWindow = [
    addDays(demandEnd, -(policy.demand.DEMAND_WINDOW_DAYS - 1)),
    demandEnd,
  ] as const;
  const covered = targets.some(
    (target) =>
      target.start === demandWindow[0] &&
      target.end === demandWindow[1] &&
      target.grain === p.TRAFFIC_DEFAULT_GRANULARITY,
  );
  if (!input.displayOnly && !covered)
    add({
      start: demandWindow[0],
      end: demandWindow[1],
      grain: p.TRAFFIC_DEFAULT_GRANULARITY,
      preset: null,
      verifies: false,
    });
  const planned = new Set(targets.map((t) => `${t.start}|${t.end}|${t.grain}`));
  const stale = input.overlapping.filter(
    (window) =>
      !isGeneration(input.lastSynced, window) &&
      !planned.has(`${window.start}|${window.end}|${window.granularity}`),
  );
  return { targets, demandWindow, stale };
}

export function windowsOf(targets: readonly TargetWindow[]) {
  return [...groupBy(targets, (target) => `${target.start}|${target.end}`).values()].map(
    ([head, ...rest]) => ({
      start: head.start,
      end: head.end,
      targets: [head, ...rest],
      grains: [head.grain, ...rest.map((target) => target.grain)] satisfies NonEmpty<string>,
    }),
  );
}
