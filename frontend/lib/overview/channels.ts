import type { z } from 'zod';

import type {
  aiTrafficOverviewSchema,
  CommandCenter,
  CommerceShoppingOverview,
  PerceptionResponse,
  SiteHealthDashboard,
  Visibility,
} from '@citeladder/contracts';
import { isActiveCrawl } from '@citeladder/contracts/site-health';
import type { PerformanceDashboard } from '@/lib/api/performance';

import { formatScore, percentText, pluralCount } from '@/lib/format';
import { describesTooFew, shareReading } from '@/lib/visibility/perception';
import { PROMPT_BUILDER_HREF } from '@/lib/prompts/routes';

export type Read<T> =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'failed' }>
  | Readonly<{ kind: 'loaded'; data: T }>;

export type ChannelAction =
  | Readonly<{ kind: 'launch' }>
  | Readonly<{ kind: 'link'; verb: ChannelVerb; label: string; href: string }>
  | Readonly<{ kind: 'source'; provider: 'gsc' | 'ga4' }>
  | Readonly<{ kind: 'crawl-logs' }>;

export type ChannelVerb = 'add' | 'run' | 'import';

export type ChannelStamp =
  | Readonly<{ kind: 'at'; verb: string; at: string }>
  | Readonly<{ kind: 'day'; verb: string; day: string }>
  | Readonly<{ kind: 'window'; days: number; measured?: number }>;

export type ChannelState =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'failed' }>
  | Readonly<{ kind: 'live'; value: string; leader: string | null; stamp: ChannelStamp }>
  | Readonly<{ kind: 'working'; label: string }>
  | Readonly<{
      kind: 'missing';
      absence: 'not_run' | 'not_connected' | 'too_few' | 'none' | 'unavailable' | 'not_measured';
      action: ChannelAction | null;
    }>;

export type ChannelGroup = 'ai' | 'web';

export type ChannelRow = Readonly<{
  key: string;
  group: ChannelGroup;
  channel: string;
  href: string;
  measure: string;
  state: ChannelState;
}>;

export type AiTrafficOverview = z.infer<typeof aiTrafficOverviewSchema>;

export type AnalyticsRead = Readonly<{
  connected: boolean;
  volume: AiTrafficOverview['referrals']['referral_volume'];
}>;

export type ChannelInputs = Readonly<{
  data: CommandCenter;
  visibility: Read<Visibility | null>;
  perception: Read<PerceptionResponse>;
  site: Read<SiteHealthDashboard>;
  shopping: Read<CommerceShoppingOverview>;
  search: Read<PerformanceDashboard>;
  analytics: Read<AnalyticsRead>;
  traffic: Read<AiTrafficOverview>;
}>;

const percentOfHundred = (value: number) => percentText(value / 100);

const missing = (
  absence: Extract<ChannelState, { kind: 'missing' }>['absence'],
  action: ChannelAction | null = null,
): ChannelState => ({ kind: 'missing', absence, action });

const link = (verb: ChannelVerb, label: string, href: string): ChannelAction => ({
  kind: 'link',
  verb,
  label,
  href,
});

function fromRead<T>(read: Read<T>, state: (data: T) => ChannelState): ChannelState {
  if (read.kind === 'loaded') return state(read.data);
  return read;
}

function leaderOf(rows: readonly Readonly<{ name: string; value: number | null }>[]) {
  const top = rows
    .filter((row): row is { name: string; value: number } => row.value !== null)
    .reduce<{ name: string; value: number } | null>(
      (best, row) => (best === null || row.value > best.value ? row : best),
      null,
    );
  return top ? `${top.name} ${percentText(top.value)}` : null;
}

function answersState({ data, visibility }: ChannelInputs): ChannelState {
  const run = data.measurement;
  if (!run) {
    if (data.active_prompt_count === 0)
      return missing('not_run', link('add', 'Add prompts', PROMPT_BUILDER_HREF));
    if (data.next_action.kind === 'audit_running') return { kind: 'working', label: 'Running' };
    return missing('not_run', { kind: 'launch' });
  }
  const value = data.state.visibility.value;
  if (value === null) return missing('unavailable');
  const rankings = visibility.kind === 'loaded' ? (visibility.data?.rankings ?? []) : [];
  return {
    kind: 'live',
    value: percentOfHundred(value),
    leader: leaderOf(
      rankings
        .filter((row) => !row.is_brand)
        .map((row) => ({ name: row.name, value: row.mention_rate })),
    ),
    stamp: { kind: 'at', verb: 'Measured', at: run.completed_at },
  };
}

function perceptionState({ data, perception }: ChannelInputs): ChannelState {
  const run = data.measurement;
  if (!run) return missing('not_run');
  return fromRead(perception, (read) => {
    if (read.state === 'pending') return { kind: 'working', label: 'Classifying' };
    if (read.state === 'unavailable')
      return describesTooFew(read) ? missing('too_few') : { kind: 'failed' };
    const score = read.state === 'value' ? (read.brand?.score ?? null) : null;
    if (!score) return missing('none');
    const reading = shareReading(score.positive_share, score.classified);
    if (reading.kind === 'too_few') return missing('too_few');
    return {
      kind: 'live',
      value: reading.text,
      leader: null,
      stamp: { kind: 'at', verb: 'Measured', at: run.completed_at },
    };
  });
}

function sourcesState({ data }: ChannelInputs): ChannelState {
  const { observed_at: observed, citation_share: share } = data.track;
  if (!observed) return missing('not_run');
  if (share.value === null) return missing('unavailable');
  return {
    kind: 'live',
    value: percentOfHundred(share.value),
    leader: null,
    stamp: { kind: 'at', verb: 'Measured', at: observed },
  };
}

function websiteState({ site }: ChannelInputs): ChannelState {
  return fromRead(site, (dashboard) => {
    const { completed_at: at, score_summary: scores } = dashboard.last_result ?? {
      completed_at: dashboard.crawl?.completed_at,
      score_summary: dashboard.score_summary,
    };
    if (!dashboard.last_result && dashboard.crawl && isActiveCrawl(dashboard.crawl.status))
      return { kind: 'working', label: 'Crawling' };
    if (!at) return missing('not_run', link('run', 'Run crawl', '/site'));
    if (!scores) return missing('unavailable');
    const fundamentals = formatScore(scores.web_fundamentals_score);
    const readiness = formatScore(scores.aeo_readiness_score);
    return {
      kind: 'live',
      value: [fundamentals, readiness]
        .map((score) => (typeof score === 'string' ? score : '—'))
        .join(' · '),
      leader: null,
      stamp: { kind: 'at', verb: 'Crawled', at },
    };
  });
}

function shoppingState({ shopping }: ChannelInputs): ChannelState {
  return fromRead(shopping, (overview) => {
    if (overview.executions === 0)
      return missing('not_run', link('import', 'Import Shopify store', '/products'));
    const owned = overview.brands.find((brand) => brand.owned)?.share_of_shelf ?? null;
    return {
      kind: 'live',
      value: owned === null ? '—' : percentText(owned),
      leader: leaderOf(
        overview.brands
          .filter((brand) => !brand.owned)
          .map((brand) => ({ name: brand.brand, value: brand.share_of_shelf })),
      ),
      stamp: overview.category_shelf
        ? { kind: 'at', verb: 'Measured', at: overview.category_shelf.measured_at }
        : { kind: 'window', days: overview.window_days },
    };
  });
}

function searchState({ search }: ChannelInputs): ChannelState {
  return fromRead(search, ({ selected, coverage }) => {
    if (selected.evidence_state === 'not_run')
      return missing('not_connected', { kind: 'source', provider: 'gsc' });
    const { clicks, impressions } = selected.totals;
    const value = [
      clicks === null ? null : pluralCount(clicks, 'click'),
      impressions === null ? null : pluralCount(impressions, 'impression'),
    ].filter((part) => part !== null);
    return {
      kind: 'live',
      value: value.length ? value.join(' · ') : '—',
      leader: null,
      stamp: coverage.latest_date
        ? { kind: 'day', verb: 'Imported', day: coverage.latest_date }
        : { kind: 'window', days: 0 },
    };
  });
}

function referralState({ analytics }: ChannelInputs): ChannelState {
  return fromRead(analytics, ({ connected, volume }) => {
    if (!connected) return missing('not_connected', { kind: 'source', provider: 'ga4' });
    if (!volume.length) return missing('not_measured');
    const measured = volume.flatMap(({ value }) => (value === null ? [] : [value]));
    if (!measured.length) return missing('unavailable');
    const visits = measured.reduce((sum, value) => sum + value, 0);
    return {
      kind: 'live',
      value: pluralCount(visits, 'session'),
      leader: null,
      stamp: { kind: 'window', days: volume.length, measured: measured.length },
    };
  });
}

function crawlerState({ traffic }: ChannelInputs): ChannelState {
  return fromRead(traffic, ({ crawl }) => {
    if (crawl.connection === 'not_connected')
      return missing('not_connected', { kind: 'crawl-logs' });
    if (crawl.connection === 'awaiting_data' || !crawl.last_processed_at)
      return { kind: 'working', label: 'Awaiting data' };
    return {
      kind: 'live',
      value: crawl.requests === null ? '—' : pluralCount(crawl.requests, 'request'),
      leader: null,
      stamp: { kind: 'at', verb: 'Processed', at: crawl.last_processed_at },
    };
  });
}

const CHANNELS = [
  {
    key: 'answers',
    group: 'ai',
    channel: 'AI answers',
    href: '/insights',
    measure: 'Named in answers',
    state: answersState,
  },
  {
    key: 'perception',
    group: 'ai',
    channel: 'What AI says',
    href: '/perception',
    measure: 'Positive when named',
    state: perceptionState,
  },
  {
    key: 'sources',
    group: 'ai',
    channel: 'Pages AI cites',
    href: '/visibility?tab=domains',
    measure: 'Owned citation rate',
    state: sourcesState,
  },
  {
    key: 'shopping',
    group: 'ai',
    channel: 'AI shopping answers',
    href: '/products/overview',
    measure: 'Share of shelf',
    state: shoppingState,
  },
  {
    key: 'website',
    group: 'web',
    channel: 'Website',
    href: '/site',
    measure: 'Fundamentals · AEO readiness',
    state: websiteState,
  },
  {
    key: 'search',
    group: 'web',
    channel: 'Google and Bing search',
    href: '/performance',
    measure: 'Clicks and impressions',
    state: searchState,
  },
  {
    key: 'referrals',
    group: 'web',
    channel: 'AI referral visits',
    href: '/ai-traffic',
    measure: 'AI sessions',
    state: referralState,
  },
  {
    key: 'crawlers',
    group: 'web',
    channel: 'AI crawlers',
    href: '/ai-traffic',
    measure: 'Crawler requests',
    state: crawlerState,
  },
] as const satisfies readonly (Omit<ChannelRow, 'state'> & {
  state: (inputs: ChannelInputs) => ChannelState;
})[];

export function channelRows(inputs: ChannelInputs): ChannelRow[] {
  return CHANNELS.map(({ state, ...row }) => ({ ...row, state: state(inputs) }));
}

export function liveCount(rows: readonly ChannelRow[]): number {
  return rows.filter((row) => row.state.kind === 'live').length;
}
