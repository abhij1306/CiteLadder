import { describe, expect, it } from 'vite-plus/test';
import { fireEvent, render, screen } from '@testing-library/react';

import { StatusStrip } from './status-strip';
import type { SiteCrawl } from '@citeladder/contracts';
import { COMPLETE_CLASSIFICATION_PROJECTION } from '@/test/site-health-fixtures';
import { makeSiteCrawl } from '@/test/fixtures/site-health';

function crawl(overrides: Partial<SiteCrawl> = {}): SiteCrawl {
  return makeSiteCrawl({
    project_id: '44444444-4444-4444-8444-444444444444',
    status: 'running',
    analysis_status: 'running',
    analyzed_count: 1,
    counters: {
      discovered: 3,
      selected: 3,
      queued: 2,
      running: 0,
      analyzed: 1,
      errors: 0,
      blocked: 0,
      failure_breakdown: {
        robots_denied: 0,
        http_4xx: 0,
        http_5xx: 0,
        timeout: 0,
      },
      activity: {
        state: 'working',
        reason: 'active_work',
        queue_depth: 2,
        next_available_at: null,
      },
      by_page_kind: {},
    },
    score_summary: {
      web_fundamentals_score: null,
      web_fundamentals_coverage: 0,
      web_fundamentals_state: 'not_measured',
      aeo_readiness_score: null,
      aeo_measurement_coverage: 0,
      aeo_measurement_state: 'not_measured',
      web_fundamentals_checks: null,
      aeo_readiness_checks: null,
      search_eligibility: 'unknown',
      selected_count: 3,
      analyzed_count: 1,
      issue_count: 0,
      scoring_version: 's1',
      ...COMPLETE_CLASSIFICATION_PROJECTION,
      classified_page_count: 1,
      classification_expected_page_count: 1,
      scored_page_kind_set: ['article'],
      scored_page_count_by_kind: { article: 1 },
      by_page_kind: {},
      score_weighting: { kind: 'sample_average' },
    },
    completed_at: null,
    ...overrides,
  });
}

function renderStrip(props: Partial<Parameters<typeof StatusStrip>[0]> = {}) {
  return render(
    <StatusStrip
      crawl={crawl()}
      phase="analyzing"
      cancelPending={false}
      startPending={false}
      {...props}
    />,
  );
}

describe('StatusStrip — analysis activity', () => {
  it('keeps the audit copy while analysis is genuinely running', () => {
    renderStrip({
      crawl: crawl({
        status: 'running',
        analysis_status: 'running',
        score_summary: null,
      }),
    });

    expect(screen.getByText(/Auditing monitored pages/i)).toBeInTheDocument();
  });

  it('names blocked and failed categories from persisted task evidence', () => {
    renderStrip({
      crawl: crawl({
        score_summary: null,
        counters: {
          ...crawl().counters,
          blocked: 36,
          errors: 3,
          failure_breakdown: {
            robots_denied: 36,
            http_4xx: 1,
            http_5xx: 2,
            timeout: 0,
          },
        },
      }),
    });

    expect(screen.getByText('Blocked by robots.txt').parentElement?.textContent).toContain('36');
    expect(screen.getByText('HTTP 4xx').parentElement?.textContent).toContain('1');
    expect(screen.getByText('HTTP 5xx').parentElement?.textContent).toContain('2');
  });

  it('explains a persisted host-gate wait without calling it stalled', () => {
    renderStrip({
      crawl: crawl({
        score_summary: null,
        counters: {
          ...crawl().counters,
          activity: {
            state: 'waiting',
            reason: 'host_gate',
            queue_depth: 4,
            next_available_at: null,
          },
        },
      }),
    });

    expect(screen.getByText('Waiting for the site host')).toBeInTheDocument();
  });

  it('prefers the cancelling narration over the link-check copy', () => {
    renderStrip({
      crawl: crawl({ status: 'running', analysis_status: 'completed' }),
      cancelPending: true,
    });

    expect(screen.getByText(/Cancelling/i)).toBeInTheDocument();
  });
});

describe('StatusStrip — lifecycle content', () => {
  it('narrates discovery with provisional copy while scanning', () => {
    renderStrip({
      phase: 'discovering',
      crawl: crawl({
        status: 'running',
        discovery_status: 'running',
        analysis_status: 'pending',
        inventory_complete: false,
        partial_reason: '',
        score_summary: null,
      }),
    });

    expect(screen.getByText(/3 pages discovered so far/)).toBeInTheDocument();
  });

  it('freezes behind a starting notice while a fresh crawl create is in flight', () => {
    renderStrip({
      startPending: true,
      phase: 'terminal',
      crawl: crawl({ status: 'cancelled' }),
    });

    expect(screen.getByText(/Starting a fresh crawl/)).toBeInTheDocument();
    expect(screen.queryByText(/Discovery cancelled/)).not.toBeInTheDocument();
  });

  it('keeps the strip container mounted in every phase (canonical-screen invariant)', () => {
    const { rerender } = renderStrip({ phase: 'empty', crawl: null });
    const strip = screen.getByTestId('status-strip');

    for (const [phase, c] of [
      ['discovering', crawl({ discovery_status: 'running', score_summary: null })],
      ['analyzing', crawl({ score_summary: null })],
      ['dashboard', crawl({ status: 'completed' })],
      ['terminal', crawl({ status: 'failed', score_summary: null })],
    ] as const) {
      rerender(<StatusStrip crawl={c} phase={phase} cancelPending={false} startPending={false} />);
      expect(screen.getByTestId('status-strip')).toBe(strip);
    }
  });
});

describe('StatusStrip — finished crawl', () => {
  it('calls the crawl the address names selected, not the latest', () => {
    const finished = { phase: 'dashboard', crawl: crawl({ status: 'completed' }) } as const;
    const latest = renderStrip(finished);
    expect(screen.getByText(/^Latest crawl · /u)).toBeInTheDocument();
    latest.unmount();
    renderStrip({ ...finished, selected: true });
    expect(screen.getByText(/^Selected crawl · /u)).toBeInTheDocument();
  });

  it.each([
    ['dashboard', { status: 'partially_completed', partial_reason: 'analysis_incomplete' }],
    ['terminal', { status: 'failed', score_summary: null }],
    ['terminal', { status: 'cancelled', score_summary: null }],
  ] as const)('dates a selected crawl that ended early (%s, %o)', (phase, ended) => {
    const latest = renderStrip({ phase, crawl: crawl(ended) });
    expect(screen.queryByText(/Selected crawl/u)).toBeNull();
    latest.unmount();
    renderStrip({ phase, crawl: crawl(ended), selected: true });
    expect(screen.getByText(/^Selected crawl · .+\. (Some|This crawl)/u)).toBeInTheDocument();
  });
});

describe('StatusStrip — failed crawl recovery', () => {
  it('announces a partial crawl as an alert and a cancelled one as a status', () => {
    const { rerender } = renderStrip({
      phase: 'dashboard',
      crawl: crawl({ status: 'partially_completed', partial_reason: 'analysis_incomplete' }),
    });
    expect(screen.getByRole('alert')).toHaveTextContent('PartialSome pages could not be analyzed.');
    expect(screen.queryByRole('status')).toBeNull();

    rerender(
      <StatusStrip
        crawl={crawl({ status: 'cancelled' })}
        phase="dashboard"
        cancelPending={false}
        startPending={false}
      />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('CancelledThis run was cancelled.');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('offers Crawl again on a failed crawl and starts one when clicked', () => {
    let reruns = 0;
    renderStrip({
      phase: 'terminal',
      crawl: crawl({
        status: 'failed',
        score_summary: null,
        error_message: 'The site did not respond.',
      }),
      onRerun: () => {
        reruns += 1;
      },
    });
    expect(screen.getByRole('alert')).toHaveTextContent('The site did not respond.');
    fireEvent.click(screen.getByRole('button', { name: 'Crawl again' }));
    expect(reruns).toBe(1);
  });

  it('offers no rerun when the viewer may not start a crawl', () => {
    renderStrip({ phase: 'terminal', crawl: crawl({ status: 'failed', score_summary: null }) });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Crawl again' })).toBeNull();
  });
});
