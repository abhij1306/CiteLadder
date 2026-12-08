import { render as raw, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
const { project, downloadOverviewReport, queryResult, promptsResult, reads } = vi.hoisted(() => ({
  project: {
    id: '00000000-0000-4000-8000-000000000001',
    workspace_id: '00000000-0000-4000-8000-000000000002',
    name: 'Acme',
    brand_name: 'Acme',
    website_url: 'https://acme.com',
    brand: { alias_suggestions: [], aliases: [], logo_url: null },
    competitors: [],
  },
  downloadOverviewReport: vi.fn().mockResolvedValue(new Blob(['pdf'])),
  reads: { current: undefined as unknown },
  queryResult: {
    data: undefined as unknown,
    error: null as unknown,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  },
  promptsResult: {
    data: [] as unknown,
    error: null as unknown,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  },
}));
function action(id: string, title: string, severity: string) {
  return {
    id,
    project_id: project.id,
    rule_id: 'visibility.gap',
    opportunity_type: 'visibility_gap',
    severity,
    priority_score: 1,
    title,
    target_key: title,
    target_prompt_id: null,
    target_url: null,
    target_theme: null,
    target_label: null,
    action_id: id,
    system_rank: 1,
    display_rank: 1,
    order_source: 'system',
    priority_factors: {},
    evidence_summary: { count: 1, kinds: [] },
    created_at: '2026-07-28T00:00:00Z',
    updated_at: '2026-07-28T00:00:00Z',
  };
}

const loaded = <T,>(data: T) => ({ kind: 'loaded', data }) as const;

function overviewReads() {
  return {
    channels: {
      visibility: loaded({
        counts: { responses: 40, brand_responses: 4 },
        citation_totals: { citations: 231, owned_citations: 7, owned_share: 0.03 },
        rankings: [{ name: 'Rival', is_brand: false, mention_rate: 0.3 }],
      }),
      perception: { kind: 'loading' },
      site: loaded({
        phase: 'dashboard',
        crawl: { completed_at: '2026-07-28T00:00:00Z' },
        score_summary: {
          web_fundamentals_score: 83,
          aeo_readiness_score: 82,
          analyzed_count: 1558,
        },
      }),
      shopping: loaded({ executions: 0 }),
      search: loaded({ selected: { evidence_state: 'not_run' } }),
      analytics: loaded({ connected: false, visits: null, day: null }),
      traffic: loaded({ crawl: { connection: 'not_connected' } }),
    },
    topics: {
      isError: false,
      data: {
        source_audit_ids: [],
        items: [
          {
            kind: 'measured',
            topic_id: 't1',
            name: 'Cushion covers',
            renamed_from: [],
            visibility_rate: 0.25,
          },
          { kind: 'not_run', topic_id: 't2', name: 'Kitchen towels', renamed_from: [] },
          {
            kind: 'measured',
            topic_id: 't3',
            name: 'Knitted bed covers',
            renamed_from: [],
            visibility_rate: 0.5,
          },
        ],
      },
    },
  };
}

const commandCenter = {
  project,
  facts: {
    industry: 'Software',
    description: 'Analytics for growth teams',
    positioning: 'Evidence-first analytics',
    products_services: ['Analytics'],
    target_audience: 'Growth leaders',
    competitors: [],
  },
  loop: {
    connected: {
      state: 'observed',
      observed_at: '2026-07-27T00:00:00Z',
      freshness: 'current',
      coverage: ['gsc'],
      limitations: [],
    },
    analyzed: {
      state: 'partial',
      observed_at: '2026-07-27T00:00:00Z',
      freshness: 'current',
      coverage: ['site_health'],
      limitations: ['Search Demand has not refreshed yet.'],
    },
    acted: {
      state: 'not_run',
      observed_at: null,
      freshness: 'unknown',
      coverage: [],
      limitations: ['No current-cycle implementation.'],
    },
    tracked: {
      state: 'observed',
      observed_at: '2026-07-28T00:00:00Z',
      freshness: 'current',
      coverage: ['chatgpt', 'gemini'],
      limitations: [],
    },
  },
  next_action: {
    kind: 'monitor',
    title: 'Monitor — no required action',
    href: '/insights',
    opportunity_id: null,
  },
  active_prompt_count: 12,
  track: {
    citation_share: { value: 32.5, delta: 2.1 },
    engine_coverage: 2,
    observed_at: '2026-07-28T00:00:00Z',
    limitations: [],
  },
  measurement: {
    audit_id: '00000000-0000-4000-8000-000000000003',
    completed_at: '2026-07-28T00:00:00Z',
    benchmark_mode: 'consumer_like',
    logical_engines: ['chatgpt', 'gemini'],
    comparable_audit_id: '00000000-0000-4000-8000-000000000004',
    comparison_status: 'comparable',
  },
  state: {
    visibility: { value: 72.5, delta: 4.2 },
    share_of_voice: { value: 48.1, delta: 3.1 },
    brand_rank: { value: 2, delta: -1 },
  },
  movements: [
    { label: 'chatgpt', direction: 'positive', current: 72.5, previous: 68.3, delta: 4.2 },
  ],
  actions: [
    action('11111111-1111-4111-8111-111111111111', 'Who sells good soft toys online?', 'high'),
    action('22222222-2222-4222-8222-222222222222', 'Which cotton quilt brand is best?', 'medium'),
  ],
  action_order_version: 0,
  report_available: true,
  stale: false,
};

const promptSetsResult = vi.hoisted(() => ({
  status: 'success',
  data: { prompt_sets: [{ prompts: [{ enabled: true, status: 'active' }] }] },
}));
// The Launch audit dialog has its own suite; here only whether it opens matters.
vi.mock('@/components/runs/launch-dialog', () => ({
  LaunchDialog: ({ open }: { open: boolean }) =>
    open ? <dialog open aria-label="Launch run" /> : null,
}));
vi.mock('@tanstack/react-query', () => ({
  queryOptions: <T,>(options: T) => options,
  useQuery: (options: { queryKey: readonly unknown[] }) => {
    if (options.queryKey[0] === 'providers') return { data: providerCatalogFixture };
    if (options.queryKey[0] === 'prompts') return promptSetsResult;
    return options.queryKey[0] === 'visibility' ? promptsResult : queryResult;
  },
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@/lib/api/projects', () => ({
  projectsApi: { getCommandCenter: vi.fn(), downloadOverviewReport },
  projectQueries: {
    commandCenter: ({ projectId }: { projectId: string }) => ({
      queryKey: ['projects', 'command-center', projectId],
    }),
  },
}));
vi.mock('@/lib/overview/overview-queries', () => ({
  useOverviewReads: () => reads.current,
}));
import { TooltipProvider } from '@/components/ui/tooltip';
import { ActiveProjectScopeProvider } from '@/lib/project/active-project-scope';
import { ProjectSelectionProvider } from '@/lib/project/project-scope';
import { projectScope, testProjectSelection, type TestRole } from '@/test/render';
import { makeProject } from '@/test/fixtures/project';
import { ApiError } from '@/lib/api/errors';
import { providerCatalogFixture } from '@/test/provider-catalog-fixture';
import { DashboardScreen } from './dashboard-screen';

const scopeProject = makeProject({
  id: project.id,
  workspace_id: project.workspace_id,
  name: project.name,
  brand_name: project.brand_name,
  website_url: project.website_url,
});

function renderDashboard(ui: ReactElement, role: TestRole = 'owner') {
  const selection = testProjectSelection(projectScope(scopeProject, role));
  function RouterTestWrapper({ children }: Readonly<{ children: ReactNode }>) {
    return (
      <MemoryRouter initialEntries={['/projects']}>
        <ProjectSelectionProvider value={selection}>
          <ActiveProjectScopeProvider project={scopeProject}>{children}</ActiveProjectScopeProvider>
        </ProjectSelectionProvider>
      </MemoryRouter>
    );
  }
  return raw(ui, { wrapper: RouterTestWrapper });
}

async function exportPdf(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Export PDF' }));
}

describe('DashboardScreen', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  beforeEach(() => {
    queryResult.data = commandCenter;
    queryResult.error = null;
    queryResult.isLoading = false;
    queryResult.isError = false;
    queryResult.refetch.mockReset();
    promptsResult.data = [];
    reads.current = overviewReads();
  });

  function renderOverview(role: TestRole = 'owner') {
    return renderDashboard(
      <TooltipProvider>
        <DashboardScreen />
      </TooltipProvider>,
      role,
    );
  }

  it('reads top to bottom: the figures, the channel table, then topics beside top actions', () => {
    renderOverview();
    const figures = screen.getByRole('group', { name: 'Overview figures' });
    expect(within(figures).getByText('72.5%')).toBeVisible();
    expect(within(figures).getByText('Named in 4 of 40 answers · Insights')).toBeVisible();
    expect(within(figures).getByText('7 of 231')).toBeVisible();
    expect(within(figures).getByText('82')).toBeVisible();
    expect(within(figures).getByText('1,558 pages crawled · Site health')).toBeVisible();
    expect(within(figures).getByText('3 of 9')).toBeVisible();
    const order = [
      figures,
      screen.getByRole('heading', { name: 'Where buyers find Acme' }),
      screen.getByRole('heading', { name: 'AI visibility by topic' }),
      screen.getByRole('heading', { name: 'Top actions' }),
    ];
    for (const [index, node] of order.slice(1).entries())
      expect(order[index]?.compareDocumentPosition(node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('shows a measured channel with its leader and links each unconnected channel to its setup', () => {
    const { container } = renderOverview();
    const answers = container.querySelector<HTMLElement>('[data-channel="answers"]');
    expect(answers).not.toBeNull();
    expect(within(answers ?? document.body).getByText('vs Rival 30.0%')).toBeVisible();
    const search = container.querySelector<HTMLElement>('[data-channel="search"]');
    expect(within(search ?? document.body).getByText('Not connected')).toBeVisible();
    expect(
      within(search ?? document.body).getByRole('link', { name: 'Connect Search Console' }),
    ).toHaveAttribute('href', expect.stringContaining('/performance'));
  });

  it('hides setup buttons from a Viewer but keeps the channel state', () => {
    const { container } = renderOverview('viewer');
    const search = container.querySelector<HTMLElement>('[data-channel="search"]');
    expect(within(search ?? document.body).getByText('Not connected')).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Connect Search Console' })).not.toBeInTheDocument();
  });

  it('ranks measured topics by visibility and leaves unmeasured ones out', () => {
    renderOverview();
    const topics = screen.getByRole('list', { name: 'AI visibility by topic' });
    expect(
      within(topics)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Knitted bed covers50.0%', 'Cushion covers25.0%']);
  });

  it('shows topics as not measured when no audit has completed, and other read failures as errors', () => {
    const failed = (code: string) => ({
      ...overviewReads(),
      topics: {
        isError: true,
        error: new ApiError('No completed audit', 404, '', undefined, { code }),
      },
    });
    reads.current = failed('visibility_not_measured');
    const { unmount } = renderOverview();
    expect(screen.getByText('No topic measured yet.')).toBeVisible();
    expect(screen.queryByText("Couldn't load topics")).not.toBeInTheDocument();
    unmount();

    reads.current = failed('not_found');
    renderOverview();
    expect(screen.getByText("Couldn't load topics")).toBeVisible();
  });

  it('lists open actions in their shared order with priority, each linked to its Action', () => {
    renderOverview();
    const list = screen.getByRole('list', { name: 'Top actions' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => within(item).getByRole('link').textContent)).toEqual([
      'Who sells good soft toys online?',
      'Which cotton quilt brand is best?',
    ]);
    expect(within(items[0] ?? list).getByRole('link')).toHaveAttribute(
      'href',
      expect.stringContaining('/actions/11111111-1111-4111-8111-111111111111'),
    );
    expect(within(items[0] ?? list).getByText('High')).toBeVisible();
  });

  it('does not remount unrelated dashboard state when the action order changes', () => {
    const view = renderDashboard(
      <TooltipProvider>
        <DashboardScreen />
      </TooltipProvider>,
    );
    const companyFacts = screen.getByRole('heading', { name: 'Company facts' });
    queryResult.data = { ...commandCenter, action_order_version: 1 };

    view.rerender(
      <TooltipProvider>
        <DashboardScreen />
      </TooltipProvider>,
    );

    expect(screen.getByRole('heading', { name: 'Company facts' })).toBe(companyFacts);
  });
  it('shows only the saved widgets, in the saved order', () => {
    layoutResult.data = {
      ...DEFAULT_LAYOUT,
      widgets: [
        { key: 'company_facts', size: 'full' },
        { key: 'project_state', size: 'half' },
      ],
      version: 3,
      customized: true,
    };
    const { container } = renderDashboard(
      <TooltipProvider>
        <DashboardScreen />
      </TooltipProvider>,
    );
    expect(
      [...container.querySelectorAll('[data-widget]')].map((cell) =>
        cell.getAttribute('data-widget'),
      ),
    ).toEqual(['company_facts', 'project_state']);
    expect(screen.queryByRole('heading', { name: 'Movement' })).not.toBeInTheDocument();
  });
  it('keeps Layout and Export PDF behind Page actions at desktop width, Layout for editors only', async () => {
    Object.defineProperty(HTMLElement.prototype, 'checkVisibility', {
      configurable: true,
      value(this: HTMLElement) {
        return !this.closest('[hidden]');
      },
    });
    onTestFinished(() => {
      Reflect.deleteProperty(HTMLElement.prototype, 'checkVisibility');
    });
    const user = userEvent.setup();
    const editor = renderDashboard(
      <TooltipProvider>
        <DashboardScreen />
      </TooltipProvider>,
    );
    expect(screen.getByRole('button', { name: /manage project/i })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Launch run' })).toBeVisible();
    const menu = await openPageActions(user);
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Layout', 'Export PDF']);
    expect(within(menu).getByRole('menuitem', { name: 'Layout' })).toHaveAttribute(
      'aria-haspopup',
      'menu',
    );
    await user.keyboard('{Escape}');
    editor.unmount();

    renderDashboard(
      <TooltipProvider>
        <DashboardScreen />
      </TooltipProvider>,
      'viewer',
    );
    expect(
      within(await openPageActions(user))
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Export PDF']);
  });
  it('downloads the authenticated Overview PDF', async () => {
    const user = userEvent.setup();
    const createObjectURL = vi.fn(() => 'blob:report');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = createObjectURL;
        static revokeObjectURL = revokeObjectURL;
      },
    );
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    renderDashboard(
      <TooltipProvider>
        <DashboardScreen />
      </TooltipProvider>,
    );
    await exportPdf(user);
    expect(downloadOverviewReport).toHaveBeenCalledWith(project.id, {
      workspaceId: project.workspace_id,
    });
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:report');
  });
  it('shows a recoverable error when report download fails', async () => {
    downloadOverviewReport.mockRejectedValueOnce(new Error('download failed'));
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = vi.fn(() => 'blob:report');
        static revokeObjectURL = vi.fn();
      },
    );
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const user = userEvent.setup();
    renderDashboard(
      <TooltipProvider>
        <DashboardScreen />
      </TooltipProvider>,
    );
    await exportPdf(user);
    expect(await screen.findByText('The report could not be downloaded. Try again.')).toBeVisible();
    await exportPdf(user);
    await waitFor(() =>
      expect(
        screen.queryByText('The report could not be downloaded. Try again.'),
      ).not.toBeInTheDocument(),
    );
  });
});
