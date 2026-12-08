import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, expect, it } from 'vite-plus/test';
import { mswServer } from '@/test/msw-server';
import { projectScope, renderWithProviders } from '@/test/render';
import { makeProject } from '@/test/fixtures/project';
import { focusByKeyboard } from '@/test/keyboard-focus';
import { PagesTable } from './pages-table';
import { TrafficUrlButton } from '@/components/ai-traffic/traffic-page-drawer';

const sortProps = { sort: 'clicks_desc', onSort: () => {}, onClearFilters: null } as const;

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const PROJECT = '88888888-8888-4888-8888-888888888888';
const PAGES = `/api/v1/projects/${PROJECT}/ai-traffic/pages`;
const project = makeProject({ id: PROJECT, workspace_id: WORKSPACE });

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => mswServer.resetHandlers());
afterAll(() => mswServer.close());

const unavailable = {
  state: 'not_connected' as const,
  value: null,
  coverage: null,
  reason: null,
};
const coverage = {
  label: 'Observed crawl coverage',
  state: 'unknown',
  share: null,
  known_pages: 200,
  observed_pages: null,
  inventory_date: null,
  inventory_complete: false,
  sample_mode: false,
};
function pathRow(slug: string) {
  return {
    url_hash: slug,
    canonical_url: `https://example.test/${slug}`,
    display_path: `/${slug}`,
    folder: '/',
    resource_class: 'html',
    crawl: { state: 'zero', value: 0, coverage: 'complete', reason: null },
    referrals: unavailable,
    citations: unavailable,
    findings: unavailable,
    search_clicks: unavailable,
    search_impressions: null,
    search_position: null,
    organic_sessions: unavailable,
    key_events: 0,
    purchase_revenue: null,
    last_crawl: null,
    errors_4xx: 0,
    errors_5xx: 0,
  };
}
function pagesBody(items: unknown[], nextCursor: string | null = null) {
  return {
    window_start: '2026-01-01',
    window_end: '2026-01-28',
    currency_code: null,
    next_cursor: nextCursor,
    observed_crawl_coverage: coverage,
    items,
  };
}
function pagerRange(text: string) {
  return (_: string, element: Element | null) =>
    element?.tagName === 'OUTPUT' && element.textContent === text;
}

function renderPages() {
  return renderWithProviders(
    <PagesTable
      workspaceId={WORKSPACE}
      projectId={PROJECT}
      filters={{ range: '30d' }}
      {...sortProps}
    />,
    { projectSelection: projectScope(project) },
  );
}

it('keeps inventory, zero, partial values and distinct unavailable reasons readable', async () => {
  mswServer.use(
    http.get(PAGES, () =>
      HttpResponse.json(
        pagesBody([
          {
            ...pathRow('long-page'),
            crawl: unavailable,
            referrals: { state: 'zero', value: 0, coverage: 'complete', reason: null },
            citations: { state: 'value', value: 12, coverage: 'partial', reason: 'limited_window' },
            findings: { state: 'value', value: 1, coverage: null, reason: null },
            errors_4xx: null,
            errors_5xx: null,
          },
          {
            ...pathRow('second'),
            crawl: { state: 'value', value: 5, coverage: 'partial', reason: 'missing_days' },
            key_events: null,
            errors_5xx: null,
          },
        ]),
      ),
    ),
  );
  const user = userEvent.setup();
  renderPages();
  const row = await screen.findByRole('row', { name: /long-page/ });
  expect(within(row).getAllByRole('cell', { name: '0' })).toHaveLength(2);
  expect(within(row).getByRole('cell', { name: '1' })).toBeVisible();
  const partial = within(row).getByRole('button', {
    name: '12 citations',
  });
  expect(partial.textContent).toBe('12');
  const missing = within(row).getByRole('button', { name: 'Not connected' });
  expect(missing.textContent).toBe('—Not connected');
  focusByKeyboard(missing);
  expect(await screen.findByRole('tooltip')).toHaveTextContent('requests: Not connected');
  await user.keyboard('{Escape}');
  expect(within(row).getAllByRole('cell').at(-1)?.textContent).toBe('—Unavailable');
  const second = screen.getByRole('row', { name: /\/second/ });
  expect(within(second).getAllByRole('cell').at(-1)?.textContent).toBe('0 / —Unavailable');
});

it('leaves out a column no row measures, and gives way to one state when none is', async () => {
  const unmeasured = {
    ...pathRow('unmeasured'),
    crawl: unavailable,
    key_events: null,
    errors_4xx: null,
    errors_5xx: null,
  };
  let rows: unknown[] = [pathRow('a'), pathRow('b')];
  mswServer.use(http.get(PAGES, () => HttpResponse.json(pagesBody(rows))));
  const view = renderPages();
  const table = await screen.findByRole('table', {
    name: 'Pages with search, analytics, AI and site health signals',
  });
  await within(table).findByRole('row', { name: /\/a\b/ });
  expect(
    within(table)
      .getAllByRole('columnheader')
      .map((head) => head.textContent),
  ).toEqual(['Page', 'Bot requests', 'Key events', '4xx / 5xx']);

  const searched = (slug: string, clicks: number, impressions: number) => ({
    ...pathRow(slug),
    search_clicks: {
      state: clicks ? 'value' : 'zero',
      value: clicks,
      coverage: 'complete',
      reason: null,
    },
    search_impressions: impressions,
  });
  rows = [searched('shown', 14, 200), searched('hidden', 0, 0)];
  await view.queryClient.refetchQueries();
  const shown = await within(table).findByRole('row', { name: /\/shown/ });
  const ctrAt = within(table)
    .getAllByRole('columnheader')
    .findIndex((head) => head.textContent === 'CTR');
  expect(within(shown).getAllByRole('cell')[ctrAt]?.textContent).toBe('7.0%');
  const hidden = within(table).getByRole('row', { name: /\/hidden/ });
  expect(within(hidden).getAllByRole('cell')[ctrAt]?.textContent).toBe('—No impressions');

  rows = [unmeasured];
  await view.queryClient.refetchQueries();
  expect(await screen.findByText(/No signal measured these pages/)).toBeVisible();
  expect(screen.queryByRole('columnheader')).toBeNull();
});

it('keeps the rows and the pager on screen while the next page loads', async () => {
  let releaseSecond!: () => void;
  const secondHeld = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const asked: string[] = [];
  const firstPage = Array.from({ length: 10 }, (_, index) => pathRow(`first-${index + 1}`));
  mswServer.use(
    http.get(PAGES, async ({ request }) => {
      const params = new URL(request.url).searchParams;
      asked.push(`${params.get('cursor') ?? 'first'}:${params.get('limit')}`);
      if (params.get('cursor') !== 'page-2')
        return HttpResponse.json(pagesBody(firstPage, 'page-2'));
      await secondHeld;
      return HttpResponse.json(pagesBody([pathRow('second-1')]));
    }),
  );
  const user = userEvent.setup();
  renderPages();
  const table = await screen.findByRole('table', {
    name: 'Pages with search, analytics, AI and site health signals',
  });
  expect(await within(table).findByRole('row', { name: /first-1\b/ })).toBeVisible();
  expect(screen.getByText(pagerRange('1–10 pages'))).toBeVisible();

  await user.click(screen.getByRole('button', { name: 'Next page' }));
  await waitFor(() => expect(asked).toEqual(['first:10', 'page-2:10']));
  expect(within(table).getByRole('row', { name: /first-10\b/ })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
  expect(screen.queryByText('Loading pages…')).not.toBeInTheDocument();

  releaseSecond();
  expect(await within(table).findByRole('row', { name: /second-1\b/ })).toBeVisible();
  expect(within(table).queryByRole('row', { name: /first-1\b/ })).not.toBeInTheDocument();
  expect(screen.getByText(pagerRange('11–11 pages'))).toBeVisible();
  expect(screen.getByRole('button', { name: 'Previous page' })).toBeEnabled();
});

it('never shows one workspace’s rows while another workspace’s page loads', async () => {
  const OTHER_WORKSPACE = '22222222-2222-4222-8222-222222222222';
  let releaseOther!: () => void;
  const otherHeld = new Promise<void>((resolve) => {
    releaseOther = resolve;
  });
  mswServer.use(
    http.get(PAGES, async ({ request }) => {
      if (request.headers.get('x-workspace-id') !== OTHER_WORKSPACE)
        return HttpResponse.json(pagesBody([pathRow('first-workspace')]));
      await otherHeld;
      return HttpResponse.json(pagesBody([pathRow('other-workspace')]));
    }),
  );
  const view = renderPages();
  const table = await screen.findByRole('table', {
    name: 'Pages with search, analytics, AI and site health signals',
  });
  expect(await within(table).findByRole('row', { name: /first-workspace/ })).toBeVisible();

  view.rerender(
    <PagesTable
      workspaceId={OTHER_WORKSPACE}
      projectId={PROJECT}
      filters={{ range: '30d' }}
      {...sortProps}
    />,
  );
  expect(within(table).queryByRole('row', { name: /first-workspace/ })).not.toBeInTheDocument();
  expect(within(table).queryByRole('row', { name: /other-workspace/ })).not.toBeInTheDocument();

  releaseOther();
  expect(await within(table).findByRole('row', { name: /other-workspace/ })).toBeVisible();
});

it('shows only the AI traffic section for a page Site health never saw', async () => {
  const row = {
    ...pathRow('guide'),
    crawl: { state: 'value', value: 3, coverage: 'partial', reason: null },
    search_clicks: { state: 'value', value: 14, coverage: 'complete', reason: null },
  };
  mswServer.use(
    http.get(`${PAGES}/${row.url_hash}`, () =>
      HttpResponse.json({
        page: row,
        window_start: '2026-01-01',
        window_end: '2026-01-28',
        crawls: [],
        referrals: [],
        citations: [],
        site_page: null,
        provenance: { crawl_id: null, formula_version: '1', bounded: false },
      }),
    ),
  );
  const user = userEvent.setup();
  renderWithProviders(<TrafficUrlButton urlHash={row.url_hash} />, {
    projectSelection: projectScope(project),
  });
  await user.click(screen.getByRole('button', { name: 'View AI traffic' }));
  const panel = await screen.findByRole('dialog', { name: '/guide' });
  const record = async (name: string) =>
    (await within(panel).findByText(name, { selector: 'dt' })).nextElementSibling?.textContent;
  expect(await record('Crawler requests')).toBe('3Partial coverageCrawlers');
  expect(await record('Search clicks')).toBe('14Performance');
  expect(await record('Organic search sessions')).toBe('—Not connected');
  expect(await record('Tracked citations')).toBe('—Not connectedVisibility');
  expect(
    within(panel)
      .getAllByRole('tab')
      .map((tab) => tab.textContent),
  ).toEqual(['AI traffic']);
});

it('opens the Site health page drawer with the table’s crawler when the path has one', async () => {
  let detailParams: URLSearchParams | null = null,
    listSort: string | null = null,
    sitePageAsked = false;
  const row = pathRow('guide');
  mswServer.use(
    http.get(PAGES, ({ request }) => {
      listSort = new URL(request.url).searchParams.get('sort');
      return HttpResponse.json(pagesBody([row]));
    }),
    http.get(`${PAGES}/${row.url_hash}`, ({ request }) => {
      detailParams = new URL(request.url).searchParams;
      return HttpResponse.json({
        page: row,
        window_start: '2026-01-01',
        window_end: '2026-01-28',
        crawls: [],
        referrals: [],
        citations: [],
        site_page: { crawl_id: 'crawl-1', site_url_id: 'url-1' },
        provenance: { crawl_id: 'crawl-1', formula_version: '1', bounded: false },
      });
    }),
    http.get('/api/v1/site-crawls/crawl-1/pages/url-1', () => {
      sitePageAsked = true;
      return HttpResponse.json({ detail: 'gone' }, { status: 404 });
    }),
  );
  const user = userEvent.setup();
  renderWithProviders(
    <PagesTable
      workspaceId={WORKSPACE}
      projectId={PROJECT}
      filters={{ range: '30d', bot_id: 'openai_oai_searchbot' }}
      {...sortProps}
    />,
    { projectSelection: projectScope(project) },
  );
  await user.click(
    await screen.findByRole('button', { name: 'View signals for https://example.test/guide' }),
  );
  await waitFor(() => expect(detailParams).not.toBeNull());
  expect(await screen.findByText("Couldn't load this page")).toBeVisible();
  expect(sitePageAsked).toBe(true);
  expect(listSort).toBe('clicks_desc');
  expect(Object.fromEntries(detailParams!)).toEqual({
    range: '30d',
    bot_id: 'openai_oai_searchbot',
  });
});
