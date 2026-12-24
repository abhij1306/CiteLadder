import type { AnswerStates } from '@citeladder/contracts/visibility';

import type { TrendEvent, TrendPoint } from '@/components/ui/series-data';
import type { PromptHistory } from '@citeladder/contracts';
import { formatDisplayDate, formattedText } from '@/lib/format';
import { formatWholePercent } from '@/lib/visibility/dashboard';
import { launchedAt, runDates } from '@/lib/visibility/run-dates';

type HistoryPoint = PromptHistory['points'][number];

export function promptHistoryHref(promptId: string): `/${string}` {
  return `/prompts/${encodeURIComponent(promptId)}`;
}

const percent = (rate: number | null) => (rate === null ? null : rate * 100);

export function mentionRatePoints(points: readonly HistoryPoint[], timeZone: string): TrendPoint[] {
  const dates = runDates(points, timeZone);
  return points.map((point, index) => {
    const value = percent(point.mention_rate);
    return {
      label: `${dates[index]?.dateLabel} · ${value === null ? 'No answers' : formattedText(formatWholePercent(value))}`,
      axisLabel: dates[index]?.label,
      value,
      timestamp: new Date(launchedAt(point)).getTime(),
      breakBefore: point.comparable_with_previous === false,
    };
  });
}

export function enginesAsked(
  points: readonly HistoryPoint[],
  from: string | undefined,
): readonly string[] | null {
  const engines = new Set<string>();
  for (const point of points) {
    if (from !== undefined && Date.parse(point.completed_at) < Date.parse(from)) continue;
    if (!point.engines) return null;
    for (const engine of point.engines) engines.add(engine);
  }
  return [...engines];
}

export function ownedCitationValues(points: readonly HistoryPoint[]): (number | null)[] {
  return points.map((point) => percent(point.owned_citation_rate));
}

export function implementationEvents(
  implementations: PromptHistory['implementations'],
  timeZone: string,
): TrendEvent[] {
  return implementations.map((item) => ({
    key: `${item.action_id}:${item.implemented_at}`,
    timestamp: new Date(item.implemented_at).getTime(),
    kind: 'action',
    label: `Marked implemented ${formatDisplayDate(item.implemented_at, timeZone)}: ${item.title}`,
  }));
}

export const ANSWER_STATES = [
  { key: 'mentioned_and_cited', label: 'Mentioned and cited' },
  { key: 'mentioned_only', label: 'Mentioned only' },
  { key: 'cited_only', label: 'Cited only' },
  { key: 'neither', label: 'Neither' },
] as const satisfies readonly { key: keyof AnswerStates; label: string }[];
