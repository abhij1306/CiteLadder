import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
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
    http.get(root + '/crawl-logs/sources', () =>
      HttpResponse.json({ availability: 'not_in_plan', gcp_pull: null, items: [] }),
    ),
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
