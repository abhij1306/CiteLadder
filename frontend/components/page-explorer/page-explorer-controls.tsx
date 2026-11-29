import type { PageSignal } from '@citeladder/contracts/ai-traffic';
import type { usePageExplorer } from '@/lib/page-explorer/use-page-explorer';
import { TRAFFIC_RANGES, VERIFICATION_OPTIONS } from '@/lib/config/crawl-logs';
import {
  choiceFilter,
  rangeFilter,
  singleFilter,
  type FilterDefinition,
} from '@/components/ui/all-filters';
import { folderChoice, resourceChoice } from '@/components/ai-traffic/traffic-controls';

type Model = ReturnType<typeof usePageExplorer>;

const SIGNAL_OPTIONS = [
  { value: 'search_clicks', label: 'Has search clicks' },
  { value: 'organic_sessions', label: 'Has organic sessions' },
  { value: 'referrals', label: 'Has AI referrals' },
  { value: 'citations', label: 'Cited in AI answers' },
  { value: 'findings', label: 'Has issues' },
  { value: 'crawl', label: 'Requested by bots' },
] as const satisfies readonly { value: PageSignal; label: string }[];

export function pageExplorerFilters({
  model,
  crawlAvailable,
}: Readonly<{ model: Model; crawlAvailable: boolean }>): FilterDefinition[] {
  const { selection } = model;
  const filters: FilterDefinition[] = [
    rangeFilter({
      value: selection.range,
      defaultValue: TRAFFIC_RANGES[0].value,
      options: TRAFFIC_RANGES,
      onChange: selection.setRange,
    }),
    singleFilter({
      id: 'signal',
      label: 'Signal',
      allLabel: 'Any signal',
      value: selection.signal,
      options: SIGNAL_OPTIONS,
      onChange: (value) =>
        selection.setSignal(SIGNAL_OPTIONS.find((option) => option.value === value)?.value ?? null),
    }),
    folderChoice(selection.folder, selection.setFolder),
    resourceChoice(selection.resource, selection.setResource),
  ];
  if (crawlAvailable)
    filters.push(
      choiceFilter({
        id: 'verification',
        label: 'Verification',
        value: selection.verification,
        defaultValue: 'default',
        groups: [{ options: VERIFICATION_OPTIONS }],
        onChange: selection.setVerification,
      }),
    );
  if (selection.pattern)
    filters.push({
      kind: 'custom',
      id: 'insight',
      label: 'Insight',
      valueLabel: 'Filtered',
      isDefault: false,
      defaultLabel: 'every page',
      reset: () => selection.setPattern(null),
      content: null,
    });
  return filters;
}
