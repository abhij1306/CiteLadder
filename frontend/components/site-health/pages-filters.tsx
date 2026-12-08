import { useQuery } from '@tanstack/react-query';

import { choiceFilter, type FilterDefinition } from '@/components/ui/all-filters';
import { ChoiceOptions } from '@/components/ui/filter-chip';
import type { PageFilterParams, PageScoreRole } from '@/lib/api/site-health';
import { siteHealthQueries } from '@/lib/api/site-health-queries';
import { ISSUE_FILTER_OPTION_LIMIT } from '@/lib/config/site-health';
import { stringUrlCodec, useUrlState, type UrlCodec } from '@/lib/navigation/url-state';
import { issueTitle } from '@/lib/site-health/issues';
import { isSiteLevelRule } from '@/lib/site-health/site-level-evidence';

const ANY_ISSUE = '*';

export const PAGES_FILTER_URL_KEYS = [
  'pages_rule',
  'pages_indexable',
  'pages_depth',
  'pages_score',
] as const;

const INDEXABLE = [
  { value: '', label: 'All pages' },
  { value: 'yes', label: 'Indexable' },
  { value: 'no', label: 'Not indexable' },
] as const;
type IndexableChoice = (typeof INDEXABLE)[number]['value'];

const DEPTHS = [
  { value: '', label: 'All depths', min_depth: undefined, max_depth: undefined },
  { value: '0-1', label: '0–1 clicks', min_depth: 0, max_depth: 1 },
  { value: '2-3', label: '2–3 clicks', min_depth: 2, max_depth: 3 },
  { value: '4+', label: '4+ clicks', min_depth: 4, max_depth: undefined },
] as const;
type DepthChoice = (typeof DEPTHS)[number]['value'];

const SCORE_BANDS: ReadonlyArray<{
  value: string;
  label: string;
  score_role?: PageScoreRole;
  max_score?: number;
}> = [
  { value: '', label: 'All scores' },
  {
    value: 'web_fundamentals:49',
    label: 'Web fundamentals below 50',
    score_role: 'web_fundamentals',
    max_score: 49,
  },
  {
    value: 'web_fundamentals:79',
    label: 'Web fundamentals below 80',
    score_role: 'web_fundamentals',
    max_score: 79,
  },
  {
    value: 'aeo_readiness:49',
    label: 'AEO readiness below 50',
    score_role: 'aeo_readiness',
    max_score: 49,
  },
  {
    value: 'aeo_readiness:79',
    label: 'AEO readiness below 80',
    score_role: 'aeo_readiness',
    max_score: 79,
  },
];

const RULE_CODEC: UrlCodec<string> = {
  parse: (raw) => raw ?? '',
  serialize: (value) => value || null,
};
const INDEXABLE_CODEC = stringUrlCodec<IndexableChoice>(
  INDEXABLE.map((choice) => choice.value),
  '',
);
const DEPTH_CODEC = stringUrlCodec<DepthChoice>(
  DEPTHS.map((choice) => choice.value),
  '',
);
const SCORE_CODEC = stringUrlCodec<string>(
  SCORE_BANDS.map((band) => band.value),
  '',
);

export function usePagesFilterState() {
  const [rule, setRule] = useUrlState(PAGES_FILTER_URL_KEYS[0], RULE_CODEC);
  const [indexable, setIndexable] = useUrlState(PAGES_FILTER_URL_KEYS[1], INDEXABLE_CODEC);
  const [depth, setDepth] = useUrlState(PAGES_FILTER_URL_KEYS[2], DEPTH_CODEC);
  const [score, setScore] = useUrlState(PAGES_FILTER_URL_KEYS[3], SCORE_CODEC);
  return { rule, setRule, indexable, setIndexable, depth, setDepth, score, setScore };
}

type PagesFilterState = ReturnType<typeof usePagesFilterState>;

export function pagesFilterParams(
  state: Pick<PagesFilterState, 'rule' | 'indexable' | 'depth' | 'score'>,
): PageFilterParams {
  const depth = DEPTHS.find((choice) => choice.value === state.depth);
  const band = SCORE_BANDS.find((choice) => choice.value === state.score);
  return {
    rule: state.rule && state.rule !== ANY_ISSUE ? state.rule : undefined,
    with_issues: state.rule === ANY_ISSUE || undefined,
    indexable: state.indexable === '' ? undefined : state.indexable === 'yes',
    min_depth: depth?.min_depth,
    max_depth: depth?.max_depth,
    score_role: band?.score_role,
    max_score: band?.max_score,
  };
}

type IssueRuleSource = Readonly<{ workspaceId: string; crawlId: string }>;
type RuleChoice = Readonly<{ rule: string; setRule: (rule: string) => void }>;

const issueRuleOptions = ({ workspaceId, crawlId }: IssueRuleSource) =>
  siteHealthQueries.issues(workspaceId, crawlId, { limit: ISSUE_FILTER_OPTION_LIMIT });

function useIssueRuleFilter({
  source,
  choice,
  loadOptions,
}: Readonly<{ source: IssueRuleSource; choice: RuleChoice; loadOptions: boolean }>) {
  const { data } = useQuery({ ...issueRuleOptions(source), enabled: loadOptions });
  const rules = new Map(
    (data?.items ?? [])
      .filter((issue) => !isSiteLevelRule(issue.rule_id))
      .map((issue) => [issue.rule_id, issueTitle(issue)]),
  );
  if (choice.rule && choice.rule !== ANY_ISSUE && !rules.has(choice.rule))
    rules.set(choice.rule, choice.rule);
  return choiceFilter({
    id: 'rule',
    label: 'Issue',
    value: choice.rule,
    defaultValue: '',
    searchable: true,
    onChange: choice.setRule,
    groups: [
      {
        options: [
          { value: '', label: 'All pages' },
          { value: ANY_ISSUE, label: 'Any issue' },
          ...[...rules].map(([value, label]) => ({ value, label })),
        ],
      },
    ],
  });
}

function IssueRuleOptions({
  source,
  choice,
}: Readonly<{ source: IssueRuleSource; choice: RuleChoice }>) {
  return <ChoiceOptions filter={useIssueRuleFilter({ source, choice, loadOptions: true })} />;
}

export function usePagesFilters(source: IssueRuleSource): FilterDefinition[] {
  const state = usePagesFilterState();
  const choice = { rule: state.rule, setRule: state.setRule };
  const named = state.rule !== '' && state.rule !== ANY_ISSUE;
  const rule = useIssueRuleFilter({ source, choice, loadOptions: named });
  return [
    {
      kind: 'custom',
      id: rule.id,
      label: rule.label,
      valueLabel: rule.valueLabel,
      isDefault: rule.isDefault,
      defaultLabel: rule.defaultLabel,
      reset: rule.reset,
      content: <IssueRuleOptions source={source} choice={choice} />,
    },
    choiceFilter({
      id: 'indexable',
      label: 'Indexable',
      value: state.indexable,
      defaultValue: '',
      onChange: state.setIndexable,
      groups: [{ options: INDEXABLE }],
    }),
    choiceFilter({
      id: 'depth',
      label: 'Depth',
      value: state.depth,
      defaultValue: '',
      onChange: state.setDepth,
      groups: [{ options: DEPTHS }],
    }),
    choiceFilter({
      id: 'score',
      label: 'Score',
      value: state.score,
      defaultValue: '',
      onChange: state.setScore,
      groups: [{ options: SCORE_BANDS }],
    }),
  ];
}
