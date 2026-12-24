import { describe, expect, it } from 'vite-plus/test';

import type { CommandCenter } from '@citeladder/contracts';

import { channelRows, liveCount, type ChannelInputs } from './channels';

const RUN_AT = '2026-12-03T10:00:00Z';

const data = {
  project: { id: 'p', name: 'Pluchi', brand_name: 'Pluchi', website_url: 'https://pluchi.com' },
  active_prompt_count: 40,
  next_action: { kind: 'monitor', title: '', href: '/insights', opportunity_id: null },
  measurement: { completed_at: RUN_AT },
  state: { visibility: { value: 10, delta: null } },
  track: { citation_share: { value: 3, delta: null }, observed_at: RUN_AT },
} as unknown as CommandCenter;

const loaded = <T>(value: T) => ({ kind: 'loaded', data: value }) as const;

function inputs(overrides: Partial<ChannelInputs> = {}): ChannelInputs {
  return {
    data,
    visibility: loaded({
      rankings: [
        { name: 'Pluchi', is_brand: true, mention_rate: 0.1 },
        { name: 'Spaces', is_brand: false, mention_rate: 0.3 },
        { name: 'Bombay Dyeing', is_brand: false, mention_rate: 0.2 },
      ],
    }) as unknown as ChannelInputs['visibility'],
    perception: loaded({
      state: 'value',
      brand: { score: { positive_share: 1, classified: 24 } },
    }) as unknown as ChannelInputs['perception'],
    site: loaded({
      phase: 'dashboard',
      crawl: { completed_at: RUN_AT },
      score_summary: { web_fundamentals_score: 83.2, aeo_readiness_score: 81.6 },
    }) as unknown as ChannelInputs['site'],
    shopping: loaded({ executions: 0 }) as unknown as ChannelInputs['shopping'],
    search: loaded({
      selected: { evidence_state: 'not_run' },
    }) as unknown as ChannelInputs['search'],
    analytics: loaded({ connected: false, volume: [] }),
    traffic: loaded({
      crawl: { connection: 'not_connected' },
    }) as unknown as ChannelInputs['traffic'],
    ...overrides,
  };
}

const stateOf = (rows: ReturnType<typeof channelRows>, key: string) =>
  rows.find((row) => row.key === key)?.state;

describe('channelRows', () => {
  it('reports measured channels with their value, leader and date, and offers the step that starts each other one', () => {
    const rows = channelRows(inputs());
    expect(stateOf(rows, 'answers')).toEqual({
      kind: 'live',
      value: '10.0%',
      leader: 'Spaces 30.0%',
      stamp: { kind: 'at', verb: 'Measured', at: RUN_AT },
    });
    expect(stateOf(rows, 'perception')).toMatchObject({ kind: 'live', value: '100.0%' });
    expect(stateOf(rows, 'sources')).toMatchObject({ kind: 'live', value: '3.0%', leader: null });
    expect(stateOf(rows, 'website')).toEqual({
      kind: 'live',
      value: '83 · 82',
      leader: null,
      stamp: { kind: 'at', verb: 'Crawled', at: RUN_AT },
    });
    expect(
      rows.flatMap((row) =>
        row.state.kind === 'missing' && row.state.action
          ? [[row.key, row.state.absence, row.state.action]]
          : [],
      ),
    ).toEqual([
      [
        'shopping',
        'not_run',
        { kind: 'link', verb: 'import', label: 'Import Shopify store', href: '/products' },
      ],
      ['search', 'not_connected', { kind: 'source', provider: 'gsc' }],
      ['referrals', 'not_connected', { kind: 'source', provider: 'ga4' }],
      ['crawlers', 'not_connected', { kind: 'crawl-logs' }],
    ]);
    expect(liveCount(rows)).toBe(4);
    expect(rows).toHaveLength(8);
  });

  it('asks for prompts, then a run, before any run-based channel reads as measured', () => {
    const unrun = { ...data, measurement: null, track: { ...data.track, observed_at: null } };
    const noPrompts = channelRows(inputs({ data: { ...unrun, active_prompt_count: 0 } }));
    expect(stateOf(noPrompts, 'answers')).toEqual({
      kind: 'missing',
      absence: 'not_run',
      action: { kind: 'link', verb: 'add', label: 'Add prompts', href: '/prompts/build' },
    });
    const ready = channelRows(inputs({ data: unrun }));
    expect(stateOf(ready, 'answers')).toEqual({
      kind: 'missing',
      absence: 'not_run',
      action: { kind: 'launch' },
    });
    expect(stateOf(ready, 'perception')).toEqual({
      kind: 'missing',
      absence: 'not_run',
      action: null,
    });
    expect(stateOf(ready, 'sources')).toEqual({
      kind: 'missing',
      absence: 'not_run',
      action: null,
    });
    const running = channelRows(
      inputs({ data: { ...unrun, next_action: { ...data.next_action, kind: 'audit_running' } } }),
    );
    expect(stateOf(running, 'answers')).toEqual({ kind: 'working', label: 'Running' });
  });

  it('keeps a loading or failed read apart from a channel that was never run', () => {
    const rows = channelRows(inputs({ site: { kind: 'loading' }, search: { kind: 'failed' } }));
    expect(stateOf(rows, 'website')).toEqual({ kind: 'loading' });
    expect(stateOf(rows, 'search')).toEqual({ kind: 'failed' });
    expect(stateOf(rows, 'shopping')).toMatchObject({ kind: 'missing', absence: 'not_run' });
    const unscored = channelRows(
      inputs({
        site: loaded({
          phase: 'dashboard',
          crawl: { completed_at: RUN_AT },
          score_summary: null,
        }) as unknown as ChannelInputs['site'],
        perception: loaded({
          state: 'unavailable',
          reason: 'model_error',
        }) as unknown as ChannelInputs['perception'],
      }),
    );
    expect(stateOf(unscored, 'website')).toEqual({
      kind: 'missing',
      absence: 'unavailable',
      action: null,
    });
    expect(stateOf(unscored, 'perception')).toEqual({ kind: 'failed' });
  });

  it('keeps the last completed crawl on the Website row until the running one ends', () => {
    const website = (last: unknown) =>
      stateOf(
        channelRows(
          inputs({
            site: loaded({
              phase: 'dashboard',
              crawl: { status: 'running', completed_at: null },
              score_summary: { web_fundamentals_score: 20, aeo_readiness_score: 16 },
              last_result: last,
            }) as unknown as ChannelInputs['site'],
          }),
        ),
        'website',
      );
    expect(website(null)).toEqual({ kind: 'working', label: 'Crawling' });
    expect(
      website({
        completed_at: RUN_AT,
        score_summary: { web_fundamentals_score: 70, aeo_readiness_score: 61 },
      }),
    ).toMatchObject({ value: '70 · 61', stamp: { at: RUN_AT } });
  });

  it('reads connected sources with their imported day and the shelf leader', () => {
    const rows = channelRows(
      inputs({
        shopping: loaded({
          executions: 12,
          window_days: 30,
          category_shelf: null,
          brands: [
            { brand: 'Pluchi', owned: true, share_of_shelf: 0.25 },
            { brand: 'Spaces', owned: false, share_of_shelf: 0.5 },
          ],
        }) as unknown as ChannelInputs['shopping'],
        search: loaded({
          selected: {
            evidence_state: 'available',
            totals: { clicks: 1200, impressions: null },
          },
          coverage: { latest_date: '2026-12-01' },
        }) as unknown as ChannelInputs['search'],
        analytics: loaded({
          connected: true,
          volume: [
            { date: '2026-11-30', value: 4 },
            { date: '2026-12-01', value: null },
            { date: '2026-12-02', value: 1 },
          ],
        }),
        traffic: loaded({
          crawl: { connection: 'awaiting_data', last_processed_at: null },
        }) as unknown as ChannelInputs['traffic'],
      }),
    );
    expect(stateOf(rows, 'shopping')).toEqual({
      kind: 'live',
      value: '25.0%',
      leader: 'Spaces 50.0%',
      stamp: { kind: 'window', days: 30 },
    });
    expect(stateOf(rows, 'search')).toEqual({
      kind: 'live',
      value: '1,200 clicks',
      leader: null,
      stamp: { kind: 'day', verb: 'Imported', day: '2026-12-01' },
    });
    expect(stateOf(rows, 'referrals')).toEqual({
      kind: 'live',
      value: '5 sessions',
      leader: null,
      stamp: { kind: 'window', days: 3, measured: 2 },
    });
    const referrals = (value: number | null) =>
      stateOf(
        channelRows(
          inputs({
            analytics: loaded({ connected: true, volume: [{ date: '2026-12-02', value }] }),
          }),
        ),
        'referrals',
      );
    expect(referrals(null)).toEqual({
      kind: 'missing',
      absence: 'unavailable',
      action: null,
    });
    expect(referrals(0)).toMatchObject({ value: '0 sessions' });
    expect(stateOf(rows, 'crawlers')).toEqual({ kind: 'working', label: 'Awaiting data' });
  });
});
