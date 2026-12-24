import {
  formatDisplayDate,
  formatDisplayShortDate,
  formatDisplayShortTimestamp,
  formatDisplayTimestamp,
} from '@/lib/format';

type RunPoint = Readonly<{ created_at?: string | null; completed_at: string }>;
type RunDate = Readonly<{ label: string; dateLabel: string }>;

export const launchedAt = (point: RunPoint): string => point.created_at ?? point.completed_at;

export function runDates(points: readonly RunPoint[], timeZone: string): RunDate[] {
  const started = points.map((point) => {
    const at = launchedAt(point);
    return { at, day: formatDisplayDate(at, timeZone) };
  });
  const runs = new Map<string, number>();
  for (const { day } of started) runs.set(day, (runs.get(day) ?? 0) + 1);
  return started.map(({ at, day }) =>
    (runs.get(day) ?? 0) > 1
      ? {
          label: formatDisplayShortTimestamp(at, timeZone),
          dateLabel: formatDisplayTimestamp(at, timeZone),
        }
      : { label: formatDisplayShortDate(at, timeZone), dateLabel: day },
  );
}
