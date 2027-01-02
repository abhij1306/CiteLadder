import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import type { crawlSourceListSchema } from '@citeladder/contracts/ai-traffic';
import type { z } from 'zod';
import { afterAll, afterEach, beforeAll, expect, it } from 'vite-plus/test';
import { mswServer } from '@/test/msw-server';
import { chooseFilterOption, openFilterOptions } from '@/test/all-filters';
import { projectScope, renderWithProviders } from '@/test/render';
import { makeProject } from '@/test/fixtures/project';
import { PageExplorerScreen } from './page-explorer-screen';

const project = makeProject({
  id: '88888888-8888-4888-8888-888888888888',
  workspace_id: '11111111-1111-4111-8111-111111111111',
});
const root = '/api/v1/projects/' + project.id;
const notConnected = { state: 'not_connected', value: null, coverage: null, reason: null };
const page = {
  url_hash: 'a'.repeat(64),
  canonical_url: 'https://example.test/page',
  display_path: '/page',
  folder: '/page',
  resource_class: 'page',
  crawl: { state: 'zero', value: 0, coverage: 'complete', reason: null },
  referrals: { state: 'flagged', value: null, coverage: 'partial', reason: 'thresholding' },
  citations: notConnected,
  findings: { state: 'unavailable', value: null, coverage: null, reason: 'incomplete_coverage' },
  search_clicks: { state: 'value', value: 9, coverage: 'complete', reason: null },
  search_impressions: 120,
  search_position: 3.5,
  organic_sessions: notConnected,
  key_events: null,
  purchase_revenue: null,
  errors_4xx: 0,
  errors_5xx: 0,
  last_crawl: null,
};

const NO_LOG_SOURCES = {
  availability: 'disabled',
  gcp_pull: {
    availability: 'available',
    reader_email: 'citeladder-log-reader@example.iam.gserviceaccount.com',
    log_filter: 'resource.type="http_load_balancer"',
    catalog_version: '2',
  },
  items: [],
} satisfies z.input<typeof crawlSourceListSchema>;

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => {
  mswServer.resetHandlers();
  window.history.replaceState(null, '', '/pages');
});
afterAll(() => mswServer.close());

it('narrows Page explorer by signal, folder and resource and exports the same view', async () => {
  const listed: URLSearchParams[] = [];
  const exported = { value: null as URLSearchParams | null };
  mswServer.use(
    http.get('/api/v1/integrations', () => HttpResponse.json([CONNECTED])),
    http.get(`/api/v1/integrations/${CONNECTED.id}/mappings`, () => HttpResponse.json([MAPPED])),
    http.get(root + '/crawl-logs/sources', () => HttpResponse.json(NO_LOG_SOURCES)),
    http.get(root + '/ai-traffic/pages', ({ request }) => {
      listed.push(new URL(request.url).searchParams);
      return HttpResponse.json({
        window_start: '2026-10-01',
        window_end: '2026-10-30',
        currency_code: null,
        items: [page],
        next_cursor: null,
        observed_crawl_coverage: {
          state: 'unavailable',
          share: null,
          known_pages: 10,
          observed_pages: null,
          inventory_date: null,
          inventory_complete: false,
          sample_mode: true,
          label: 'Observed crawl coverage',
        },
      });
    }),
    http.get(root + '/ai-traffic/pages/export', ({ request }) => {
      exported.value = new URL(request.url).searchParams;
      return new HttpResponse('path\n/page', { headers: { 'content-type': 'text/csv' } });
    }),
    http.get(root + '/ai-traffic/pages/' + page.url_hash, () =>
      HttpResponse.json({
        page: { ...page, key_events: 2 },
        window_start: '2026-10-01',
        window_end: '2026-10-30',
        crawls: [],
        referrals: [],
        citations: [],
        site_page: null,
        provenance: { crawl_id: null, formula_version: '1', bounded: false },
      }),
    ),
  );
  const user = userEvent.setup();
  window.history.replaceState(null, '', '/pages?project=' + project.id);
  renderWithProviders(<PageExplorerScreen />, { projectSelection: projectScope(project) });
  const table = await screen.findByRole('table', {
    name: 'Pages with search, analytics, AI and site health signals',
  });
  expect(await within(table).findByRole('row', { name: /\/page/ })).toHaveTextContent('9');

  await chooseFilterOption(user, 'Signal', 'Has search clicks');
  await chooseFilterOption(user, 'Resource class', 'Page');
  await openFilterOptions(user, 'Folder');
  fireEvent.change(await screen.findByRole('textbox', { name: 'Folder' }), {
    target: { value: '/page' },
  });
  await user.keyboard('{Escape}');
  await waitFor(() =>
    expect(Object.fromEntries(listed.at(-1)!)).toMatchObject({
      signal: 'search_clicks',
      folder: '/page',
      resource_class: 'page',
      sort: 'clicks_desc',
    }),
  );
  await user.click(screen.getByRole('button', { name: /^Impressions/ }));
  await user.click(screen.getByRole('button', { name: 'Export CSV' }));
  await waitFor(() => expect(exported.value?.get('sort')).toBe('impressions_desc'));
  expect(exported.value?.get('signal')).toBe('search_clicks');
  expect(exported.value?.get('folder')).toBe('/page');

  await user.click(
    screen.getByRole('button', { name: 'View signals for https://example.test/page' }),
  );
  const panel = await screen.findByRole('dialog', { name: '/page' });
  expect(
    (await within(panel).findByText('Key events (GA4)', { selector: 'dt' })).nextElementSibling
      ?.textContent,
  ).toBe('2Flagged by a data-quality check · Partial coverage · Thresholding');
}, 20_000);

const CONNECTED = {
  id: '55555555-5555-4555-8555-555555555551',
  workspace_id: project.workspace_id,
  grant_id: '55555555-5555-4555-8555-555555555552',
  provider: 'gsc',
  label: 'example.test',
  account_ref: 'sc-domain:example.test',
  grant_status: 'connected',
  granted_scopes: [],
  last_synced_at: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};
const MAPPED = {
  id: '55555555-5555-4555-8555-555555555553',
  workspace_id: project.workspace_id,
  provider: 'gsc',
  connection_id: CONNECTED.id,
  project_id: project.id,
  property_ref: 'sc-domain:example.test',
  status: 'active',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

const LOG_SOURCE = {
  id: '55555555-5555-4555-8555-555555555554',
  kind: 'webhook',
  setup: 'custom',
  preset: 'custom_ndjson',
  buffer_interval_seconds: null,
  format: 'ndjson',
  collection_point: 'application',
  sampling: { kind: 'none' },
  origin: 'https://example.test',
  host: 'example.test',
  status: 'active',
  state: 'active',
  stall_reason: null,
  stalled_at: null,
  token_prefix: 'clw_abcdefgh',
  token_holder_left: false,
  connection: 'connected',
  last_accepted_batch: null,
  last_processed_at: null,
  rejected_lines: 0,
  overlapping_lines: 0,
  unsupported_uploads: 0,
  unsupported_batches: 0,
  pull: null,
};

it.each([
  ['no source is connected', [], [], true],
  ['only a revoked log source', [], [{ ...LOG_SOURCE, status: 'revoked', state: 'revoked' }], true],
  ['an active log source', [], [LOG_SOURCE], false],
  ['a source is connected and the period is empty', [CONNECTED], [], false],
] as const)('with no pages and %s, offers the setup', async (_, connections, items, offered) => {
  const read = { connections: 0, mappings: 0 };
  mswServer.use(
    http.get(root + '/crawl-logs/sources', () => HttpResponse.json({ ...NO_LOG_SOURCES, items })),
    http.get('/api/v1/integrations', () => {
      read.connections += 1;
      return HttpResponse.json(connections);
    }),
    http.get(`/api/v1/integrations/${CONNECTED.id}/mappings`, () => {
      read.mappings += 1;
      return HttpResponse.json([MAPPED]);
    }),
    http.get(root + '/ai-traffic/pages', () =>
      HttpResponse.json({
        window_start: '2026-10-01',
        window_end: '2026-10-30',
        currency_code: null,
        items: [],
        next_cursor: null,
        observed_crawl_coverage: {
          state: 'unavailable',
          share: null,
          known_pages: 0,
          observed_pages: null,
          inventory_date: null,
          inventory_complete: false,
          sample_mode: false,
          label: 'Observed crawl coverage',
        },
      }),
    ),
  );
  renderWithProviders(<PageExplorerScreen />, { projectSelection: projectScope(project) });
  expect(await screen.findByText('No pages were observed')).toBeVisible();
  await waitFor(() => expect(read).toEqual({ connections: 1, mappings: connections.length }));
  if (offered)
    expect(await screen.findByRole('link', { name: 'Set up data sources' })).toBeVisible();
  else expect(screen.queryByRole('link', { name: 'Set up data sources' })).toBeNull();
});

it.each([
  ['Search Console is not connected', [], '', ['clicks_desc', 'citations_desc']],
  [
    'Search Console is not connected but clicks were chosen',
    [],
    '&sort=clicks_desc',
    ['clicks_desc'],
  ],
  ['Search Console is connected', [CONNECTED], '', ['clicks_desc']],
] as const)(
  'when %s, asks for pages before the connections answer and shows the matching order',
  async (_, connections, chosen, expected) => {
    const sorts: (string | null)[] = [];
    let markAsked = () => {};
    const asked = new Promise<void>((resolve) => {
      markAsked = resolve;
    });
    mswServer.use(
      http.get('/api/v1/integrations', async () => {
        await asked;
        return HttpResponse.json(connections);
      }),
      http.get(`/api/v1/integrations/${CONNECTED.id}/mappings`, () => HttpResponse.json([MAPPED])),
      http.get(root + '/crawl-logs/sources', () => HttpResponse.json(NO_LOG_SOURCES)),
      http.get(root + '/ai-traffic/pages', ({ request }) => {
        const sort = new URL(request.url).searchParams.get('sort');
        sorts.push(sort);
        markAsked();
        return HttpResponse.json({
          window_start: '2026-10-01',
          window_end: '2026-10-30',
          currency_code: null,
          items: [{ ...page, canonical_url: `https://example.test/${sort}` }],
          next_cursor: null,
          observed_crawl_coverage: {
            state: 'unavailable',
            share: null,
            known_pages: 1,
            observed_pages: null,
            inventory_date: null,
            inventory_complete: false,
            sample_mode: false,
            label: 'Observed crawl coverage',
          },
        });
      }),
    );
    window.history.replaceState(null, '', `/pages?project=${project.id}${chosen}`);
    renderWithProviders(<PageExplorerScreen />, { projectSelection: projectScope(project) });
    expect(await screen.findByText(`/${expected.at(-1)}`)).toBeVisible();
    expect(sorts).toEqual(expected);
  },
);
