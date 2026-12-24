import { describe, expect, it } from 'vite-plus/test';
import { render, screen, within } from '@testing-library/react';

import { PageKindScores } from './page-kind-scores';
import type { SiteCrawl, SiteHealthDashboard, SiteScoreSummary } from '@citeladder/contracts';
import { COMPLETE_CLASSIFICATION_PROJECTION } from '@/test/site-health-fixtures';
import { SITE_HEALTH_UUID as PROJECT, makeSiteCrawl } from '@/test/fixtures/site-health';

function summary(overrides: Partial<SiteScoreSummary> = {}): SiteScoreSummary {
  return {
    web_fundamentals_score: 80,
    web_fundamentals_coverage: 1,
    web_fundamentals_state: 'measured',
    aeo_readiness_score: 62,
    aeo_measurement_coverage: 0.8,
    aeo_measurement_state: 'measured',
    web_fundamentals_checks: null,
    aeo_readiness_checks: null,
    search_eligibility: 'eligible',
    selected_count: 10,
    analyzed_count: 4,
    issue_count: 3,
    scoring_version: 's1',
    ...COMPLETE_CLASSIFICATION_PROJECTION,
    by_page_kind: {},
    score_weighting: { kind: 'sample_average' },
    ...overrides,
  };
}

function dashboard(scoreSummary: SiteScoreSummary | null): SiteHealthDashboard {
  return {
    project_id: PROJECT,
    crawl: null,
    score_summary: scoreSummary,
    phase: 'dashboard',
    snapshot_id: null,
    quota: { used: 4, limit: 50 },
    root_errors: [],
    last_result: null,
  };
}

function crawl(scoreSummary: SiteScoreSummary | null): SiteCrawl {
  return makeSiteCrawl({ score_summary: scoreSummary });
}

describe('PageKindScores', () => {
  it('keeps its section with an empty state before any score summary exists', () => {
    render(<PageKindScores crawl={null} dashboard={undefined} />);
    expect(screen.getByRole('heading', { name: 'Scores by page kind' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'No analysis yet' })).toBeInTheDocument();
  });

  it('says the pages are not classified yet, distinct from no summary', () => {
    render(<PageKindScores crawl={null} dashboard={dashboard(summary())} />);
    expect(screen.getByRole('heading', { name: 'Pages not classified yet' })).toBeInTheDocument();
  });

  it('renders one row per classified type with analyzed count + mean scores', () => {
    render(
      <PageKindScores
        crawl={null}
        dashboard={dashboard(
          summary({
            by_page_kind: {
              article: {
                analyzed_count: 3,
                web_fundamentals_score: 80,
                web_fundamentals_coverage: 1,
                web_fundamentals_state: 'measured',
                aeo_readiness_score: 62,
                aeo_measurement_coverage: 0.8,
                aeo_measurement_state: 'measured',
                web_fundamentals_checks: null,
                aeo_readiness_checks: null,
                aeo_measurement_reason: '',
              },
              homepage: {
                analyzed_count: 1,
                web_fundamentals_score: 90.5,
                web_fundamentals_coverage: 1,
                web_fundamentals_state: 'measured',
                aeo_readiness_score: 70,
                aeo_measurement_coverage: 0.8,
                aeo_measurement_state: 'measured',
                web_fundamentals_checks: null,
                aeo_readiness_checks: null,
                aeo_measurement_reason: '',
              },
            },
          }),
        )}
      />,
    );
    expect(screen.getByText('Homepage')).toBeInTheDocument();
    expect(screen.getByText('Article')).toBeInTheDocument();
    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.getByText('1')).toBeInTheDocument();
    expect(screen.getByText('80')).toBeInTheDocument();
    expect(screen.getByText('91')).toBeInTheDocument();
    const homepage = screen.getByText('Homepage');
    const article = screen.getByText('Article');
    expect(
      homepage.compareDocumentPosition(article) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('adds each kind\u2019s share of known URLs only when the score is weighted by it', () => {
    const kind = {
      analyzed_count: 3,
      web_fundamentals_score: 80,
      web_fundamentals_coverage: 1,
      web_fundamentals_state: 'measured',
      aeo_readiness_score: 62,
      aeo_measurement_coverage: 0.8,
      aeo_measurement_state: 'measured',
      web_fundamentals_checks: null,
      aeo_readiness_checks: null,
      aeo_measurement_reason: '',
    } satisfies SiteScoreSummary['by_page_kind'][string];
    const stratum = {
      analyzed_count: 3,
      web_fundamentals_score: 80,
      aeo_readiness_score: 62,
    };
    const weighted = summary({
      by_page_kind: { product: kind, article: kind },
      score_weighting: {
        kind: 'site_share',
        known_url_count: 1000,
        strata: [{ ...stratum, page_kind: 'product', known_url_count: 304 }],
      },
    });
    const { rerender } = render(<PageKindScores crawl={null} dashboard={dashboard(weighted)} />);
    expect(screen.getByRole('columnheader', { name: 'Share of known URLs' })).toBeVisible();
    expect(within(screen.getByRole('row', { name: /Product/ })).getByText('30.4%')).toBeVisible();
    rerender(
      <PageKindScores
        crawl={null}
        dashboard={dashboard({ ...weighted, score_weighting: { kind: 'sample_average' } })}
      />,
    );
    expect(screen.queryByRole('columnheader', { name: 'Share of known URLs' })).toBeNull();
  });

  it('renders not measured for a missing mean score, never a fabricated zero', () => {
    render(
      <PageKindScores
        crawl={null}
        dashboard={dashboard(
          summary({
            by_page_kind: {
              docs: {
                analyzed_count: 2,
                web_fundamentals_score: null,
                web_fundamentals_coverage: null,
                web_fundamentals_state: 'not_measured',
                aeo_readiness_score: null,
                aeo_measurement_coverage: null,
                aeo_measurement_state: 'not_measured',
                web_fundamentals_checks: null,
                aeo_readiness_checks: null,
                aeo_measurement_reason: '',
              },
            },
          }),
        )}
      />,
    );
    expect(screen.getByText('Docs')).toBeInTheDocument();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    expect(screen.getAllByText('Not measured').length).toBeGreaterThan(0);
  });

  it('shows a partly checked score with how many checks ran and preserves excluded state', () => {
    render(
      <PageKindScores
        crawl={null}
        dashboard={dashboard(
          summary({
            by_page_kind: {
              docs: {
                analyzed_count: 2,
                web_fundamentals_score: 46,
                web_fundamentals_coverage: 0.5,
                web_fundamentals_state: 'limited_evidence',
                aeo_readiness_score: null,
                aeo_measurement_coverage: null,
                aeo_measurement_state: 'excluded',
                web_fundamentals_checks: { run: 3, total: 6 },
                aeo_readiness_checks: null,
                aeo_measurement_reason: '',
              },
            },
          }),
        )}
      />,
    );

    expect(screen.getByText('46')).toBeInTheDocument();
    expect(screen.getByText('3 of 6 checks run')).toBeInTheDocument();
    expect(screen.getByText('Excluded')).toBeInTheDocument();
  });

  it('surfaces classifier abstentions without converting them into readiness values', () => {
    render(
      <PageKindScores
        crawl={null}
        dashboard={dashboard(
          summary({
            analyzed_count: 10,
            classified_page_count: 6,
            other_page_count: 4,
            classification_expected_page_count: 10,
            classification_coverage: 0.6,
            classification_state: 'partial',
            classification_reason_groups: { no_signals: 4 },
            scored_page_kind_set: ['article'],
            scored_page_count_by_kind: { article: 6 },
            by_page_kind: {
              article: {
                analyzed_count: 6,
                web_fundamentals_score: 80,
                web_fundamentals_coverage: 1,
                web_fundamentals_state: 'measured',
                aeo_readiness_score: 70,
                aeo_measurement_coverage: 0.8,
                aeo_measurement_state: 'measured',
                web_fundamentals_checks: null,
                aeo_readiness_checks: null,
                aeo_measurement_reason: '',
              },
              other: {
                analyzed_count: 4,
                web_fundamentals_score: 90,
                web_fundamentals_coverage: 1,
                web_fundamentals_state: 'measured',
                aeo_readiness_score: null,
                aeo_measurement_coverage: null,
                aeo_measurement_state: 'not_measured',
                web_fundamentals_checks: null,
                aeo_readiness_checks: null,
                aeo_measurement_reason: 'page_purpose_unresolved',
              },
            },
          }),
        )}
      />,
    );

    expect(screen.getByText('Other')).toBeInTheDocument();
    expect(screen.getAllByText('Not measured').length).toBeGreaterThan(0);
    expect(screen.queryByText(/purpose unresolved/i)).not.toBeInTheDocument();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });

  it('falls back to the crawl score summary when the dashboard has none', () => {
    render(
      <PageKindScores
        crawl={crawl(
          summary({
            by_page_kind: {
              about_contact: {
                analyzed_count: 1,
                web_fundamentals_score: 55,
                web_fundamentals_coverage: 1,
                web_fundamentals_state: 'measured',
                aeo_readiness_score: 45,
                aeo_measurement_coverage: 0.8,
                aeo_measurement_state: 'measured',
                web_fundamentals_checks: null,
                aeo_readiness_checks: null,
                aeo_measurement_reason: '',
              },
            },
          }),
        )}
        dashboard={dashboard(null)}
      />,
    );
    expect(screen.getByRole('region', { name: 'Scores by page kind' })).toBeInTheDocument();
    expect(screen.getByText('About / Contact')).toBeInTheDocument();
  });
});
