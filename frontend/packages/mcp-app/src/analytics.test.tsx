import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Analytics } from './analytics';
import { createController } from './controller';
import { appPolicy } from './config';

const project = '11111111-1111-4111-8111-111111111111';
const audit = '33333333-3333-4333-8333-333333333333';
const application = `https://app.example.test/insights?project=${project}`;
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-/u;
const ranking = (name: string, mention_rate: number | null, is_brand = false) => ({
  name,
  is_brand,
  mention_rate,
  citation_rate: null,
  share_of_voice: null,
  mention_count: 1,
  avg_position: null,
});
const overviewEvidence = {
  project_id: project,
  audit_id: audit,
  audit_status: 'completed',
  analyzer_version: '1',
  scoring_rule_version: '1',
  total_completed: 2,
  total_failed: 0,
  visibility_score: null,
  visibility_rate: 0.5,
  owned_citation_rate: 0,
  rankings: [
    ranking('Globex', 0.25),
    ranking('Acme', 0.5, true),
    ranking('Initech', null),
    ranking('Umbrella', 0.75),
    ranking('Hooli', 0.1),
  ],
  per_engine: [],
  avg_position: null,
  created_at: '2026-10-03T12:00:00Z',
};
const siteEvidence = {
  state: 'available',
  observed_at: '2026-10-01T12:00:00Z',
  scores: { web_fundamentals: 49.6, aeo_readiness: null, aeo_measurement_coverage: 0.5 },
  top_issues: ['Page blocked from indexing', 'Missing title', 'Thin content', 'Slow page'].map(
    (title, index) => ({ rule_id: `rule.${index}`, title, affected_pages: index + 1 }),
  ),
};
const trendPoint = (completed_at: string, rate: number | null, comparison_key: string | null) => ({
  audit_id: audit,
  completed_at,
  logical_engine: null,
  visibility_score: null,
  brand_mention_rate: rate,
  owned_citation_rate: 0,
  sov: { mention: 0.25 },
  avg_position: null,
  retrieval_enabled: true,
  rankings: [{ ...ranking('Acme', rate, true), win_rate: null }],
  source_snapshot_ids: [`44444444-4444-4444-8444-4444444444${completed_at.slice(8, 10)}`],
  analyzer_versions: ['1'],
  scoring_rule_versions: ['1'],
  spans_version_boundary: false,
  comparison_key,
  events: [],
});
const window = { from_at: '2026-10-01T00:00:00Z', to_at: '2026-10-31T00:00:00Z' };

function shown(selection: Record<string, unknown>, evidence: unknown, openLink = vi.fn()) {
  const controller = createController();
  controller.begin(selection, 'render_visibility');
  controller.receive({
    surface: 'citeladder_analytics',
    selection: { project_id: project, ...selection },
    evidence,
    links: { application },
  });
  render(<Analytics controller={controller} openLink={openLink} />);
  return controller;
}
const figures = () => [...document.querySelectorAll('dd')].map((cell) => cell.textContent);
const rows = () =>
  screen
    .getAllByRole('row')
    .slice(1)
    .map((row) => [...row.children].map((cell) => cell.textContent));

describe('CiteLadder MCP card', () => {
  it('shows the overview figures and top brands, keeping zero apart from unmeasured', async () => {
    const openLink = vi.fn();
    shown({ view: 'overview', competitor: 'Hooli' }, overviewEvidence, openLink);
    expect(screen.getByRole('heading', { name: 'AI visibility' })).toBeVisible();
    expect(screen.getByText('Audit of 3 Oct 2026')).toBeVisible();
    expect(figures()).toEqual(['50.0%', '0.0%']);
    expect(rows()).toEqual([
      ['Umbrella', '75.0%'],
      ['AcmeYou', '50.0%'],
      ['Globex', '25.0%'],
      ['Hooli', '10.0%'],
    ]);
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(uuid);
    const link = screen.getByRole('link', { name: 'Open in CiteLadder' });
    expect(link).toHaveAttribute('href', application);
    await userEvent.setup().click(link);
    expect(openLink).toHaveBeenCalledWith(application);
  });
  it('draws the requested window as one line that breaks at a gap and a changed comparison', () => {
    shown(
      { view: 'trends', ...window },
      {
        state: 'available',
        points: [
          trendPoint('2026-10-02T12:00:00Z', 0.2, 'a'),
          trendPoint('2026-10-09T12:00:00Z', 0.3, 'a'),
          trendPoint('2026-10-16T12:00:00Z', null, 'a'),
          trendPoint('2026-10-23T12:00:00Z', 0.4, 'a'),
          trendPoint('2026-10-30T12:00:00Z', 0.5, 'b'),
        ],
      },
    );
    expect(screen.getByRole('heading', { name: 'Brand mention rate' })).toBeVisible();
    expect(screen.getByText('1 Oct 2026 to 31 Oct 2026')).toBeVisible();
    expect(figures()).toEqual(['50.0%', '5']);
    const path = screen.getByRole('img').querySelector('path')?.getAttribute('d') ?? '';
    expect(path.match(/M/gu)).toHaveLength(3);
    expect(path.match(/L/gu)).toHaveLength(1);
    expect(screen.getByText('20.0%')).toBeInTheDocument();
    expect(screen.getByRole('img').querySelectorAll('circle')).toHaveLength(2);
  });
  it('marks a requested competitor without a measured value as unavailable', () => {
    shown(
      { view: 'trends', competitor: 'Acme', ...window },
      { state: 'available', points: [trendPoint('2026-10-02T12:00:00Z', null, 'a')] },
    );
    expect(screen.getByRole('heading', { name: 'Acme mention rate' })).toBeVisible();
    expect(figures()).toEqual(['—Not measured', '1']);
    expect(
      screen.getByRole('img', { name: 'Acme mention rate: 2 Oct 2026 Not measured' }),
    ).toBeVisible();
  });
  it('lists the top cited sources and says when none were cited', () => {
    const item = (key: string, annotations: number) => ({ key, annotations });
    shown(
      { view: 'sources', audit_id: audit },
      {
        state: 'available',
        items: ['a', 'b', 'c', 'd', 'e', 'f'].map((name, index) =>
          item(`${name}.example`, 9 - index),
        ),
      },
    );
    expect(screen.getByRole('heading', { name: 'Cited domains' })).toBeVisible();
    expect(rows()).toHaveLength(appPolicy.rows.sources);
    expect(rows()[0]).toEqual(['a.example', '9']);
    cleanup();
    shown({ view: 'sources', audit_id: audit }, { state: 'available', items: [] });
    expect(screen.getByText('No citations observed in this audit.')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
  it('shows Site Health scores and top issues, telling unrecorded issues from none', () => {
    const controller = createController();
    controller.begin({ project_id: project }, 'render_site_health');
    const result = (top_issues: unknown) => ({
      surface: 'citeladder_analytics',
      selection: { project_id: project, view: 'site_health', snapshot_id: audit },
      evidence: { ...siteEvidence, top_issues },
      links: { application },
    });
    controller.receive(result(siteEvidence.top_issues));
    const { unmount } = render(<Analytics controller={controller} openLink={vi.fn()} />);
    expect(screen.getByText('Crawl of 1 Oct 2026')).toBeVisible();
    expect(screen.getByText('50')).toBeInTheDocument();
    expect(document.querySelector('[data-absence="unavailable"]')).toBeInTheDocument();
    expect(rows()).toEqual([
      ['Page blocked from indexing', '1'],
      ['Missing title', '2'],
      ['Thin content', '3'],
    ]);
    unmount();
    const texts = [null, []].map((issues) => {
      const next = createController();
      next.receive(result(issues));
      const view = render(<Analytics controller={next} openLink={vi.fn()} />);
      const text = within(view.container).getByRole('main').textContent;
      view.unmount();
      return text;
    });
    expect(texts[0]).toContain('Issues are unavailable for this crawl.');
    expect(texts[1]).toContain('No issues found in this crawl.');
  });
  it.each(['overview', 'trends', 'sources', 'site_health'])(
    'treats malformed %s evidence as unavailable rather than an empty measurement',
    (view) => {
      shown(
        { view, ...(view === 'trends' ? window : {}) },
        {
          state: 'available',
          points: [{ corrupted: true }],
          items: [{ corrupted: true }],
        },
      );
      expect(screen.getByRole('alert').textContent).toMatch(/unavailable/);
    },
  );
  it('tells results still being prepared and an empty window apart from a failed read', () => {
    shown({ view: 'overview' }, { state: 'unavailable', reason: 'metrics_pending' });
    expect(screen.getByText(/still being prepared/)).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    cleanup();
    shown({ view: 'trends', ...window }, { state: 'unavailable', reason: 'no_measured_runs' });
    expect(screen.getByText('No measured runs in this window.')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
  it('rejects a result for another selection and ignores late results after a failure', () => {
    const controller = createController();
    controller.begin({ project_id: project, view: 'trends', ...window }, 'render_visibility');
    controller.receive({
      surface: 'citeladder_analytics',
      selection: {
        project_id: project,
        view: 'trends',
        ...window,
        from_at: '2026-09-01T00:00:00Z',
      },
      evidence: { state: 'unavailable', reason: 'no_measured_runs' },
      links: { application },
    });
    expect(controller.getSnapshot()).toMatchObject({ kind: 'failed' });
    controller.receive({
      surface: 'citeladder_analytics',
      selection: { project_id: project, view: 'trends', ...window },
      evidence: { state: 'unavailable', reason: 'no_measured_runs' },
      links: { application },
    });
    expect(controller.getSnapshot()).toMatchObject({ kind: 'failed' });
  });
  it('refuses an unsafe link and an oversized result, and asks to connect on disconnect', () => {
    const controller = createController();
    const result = {
      surface: 'citeladder_analytics',
      selection: { project_id: project, view: 'overview' },
      evidence: { state: 'unavailable', reason: 'no_completed_run' },
      links: { application: 'javascript:alert(1)' },
    };
    controller.receive(result);
    expect(controller.getSnapshot()).toMatchObject({ message: /unavailable/ });
    const large = createController();
    large.receive({
      ...result,
      links: { application },
      evidence: { blob: 'x'.repeat(appPolicy.maxResultBytes) },
    });
    expect(large.getSnapshot()).toMatchObject({ message: /too large/ });
    const offline = createController();
    render(<Analytics controller={offline} openLink={vi.fn()} />);
    expect(screen.getByText('Loading CiteLadder evidence…')).toBeInTheDocument();
    act(() => offline.disconnect());
    expect(screen.getByRole('alert').textContent).toMatch(/Connect your CiteLadder account/);
  });
});
