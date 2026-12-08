import type { AnswerStates } from '@citeladder/contracts/visibility';

import type { TrendEvent, TrendPoint } from '@/components/ui/series-data';
import type { PromptHistory } from '@citeladder/contracts';
import { formatDisplayDate, formatDisplayShortDate, formattedText } from '@/lib/format';
import { formatWholePercent } from '@/lib/visibility/dashboard';

type HistoryPoint = PromptHistory['points'][number];

export function promptHistoryHref(promptId: string): `/${string}` {
  return `/prompts/${encodeURIComponent(promptId)}`;
}

const percent = (rate: number | null) => (rate === null ? null : rate * 100);

export function mentionRatePoints(points: readonly HistoryPoint[], timeZone: string): TrendPoint[] {
  return points.map((point) => {
    const value = percent(point.mention_rate);
    return {
      label: `${formatDisplayDate(point.completed_at, timeZone)} · ${formattedText(formatWholePercent(value))}`,
      axisLabel: formatDisplayShortDate(point.completed_at, timeZone),
      value,
      timestamp: new Date(point.completed_at).getTime(),
      breakBefore: point.comparable_with_previous === false,
    };
  });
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
