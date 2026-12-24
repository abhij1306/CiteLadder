import { http, HttpResponse } from 'msw';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, expect, it } from 'vite-plus/test';

import { useTableFilters } from '@/components/visibility/table-filters';
import { createAppQueryClient } from '@/lib/api/query-client';
import { prefetchRoute } from '@/lib/navigation/route-prefetch';
import { VisibilitySources } from '@/components/visibility/visibility-sources';
import type { Visibility } from '@citeladder/contracts';
import { mswServer } from '@/test/msw-server';
import { makeProject } from '@/test/fixtures/project';
import { renderWithProviders } from '@/test/render';
import type { SourcesData } from '@/lib/visibility/sources';
import { useVisibilityFilters } from '@/lib/visibility/use-visibility-dashboard';

import type { SourceQueries } from './use-source-analysis';

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => {
  mswServer.resetHandlers();
  window.history.replaceState(null, '', '/');
});
afterAll(() => mswServer.close());

const RUN_ID = '00000000-0000-4000-8000-000000000001';
const project = makeProject();

function row(key: string): SourcesData['items'][number] {
  return {
    key,
    retrieved: null,
    responses: 2,
    prompts: 1,
    annotations: 2,
    urls: 1,
    response_rate: 0.5,
    prompt_coverage: 0.5,
    retrieval_rate: null,
    citation_share: 0.5,
    citation_rate: 1,
    ownership: [],
    categories: [],
    taxonomy_versions: [],
    category_unavailable: false,
    response_delta: null,
    url_hash: null,
    inspection_state: null,
    opportunity_id: null,
    standing: null,
    action_id: null,
    title: null,
    page_format: null,
    page_format_method: null,
    last_cited_at: null,
    mentions: 0,
    brands: [],
  };
}

function sources(keys: string[]): SourcesData {
  return {
    total: keys.length,
    responses: 4,
    prompts: 2,
    total_citations: 4,
    category_totals: {},
    next_cursor: null,
    as_of: '2026-03-01T00:00:00Z',
    comparison_status: 'no_baseline',
    retrieval: { responses: 0, unavailable_engines: [] },
    items: keys.map(row),
  };
}

type Selection = (engine: string) => Promise<unknown>;

const measured: Selection = () => Promise.resolve({ audit_id: RUN_ID });

function Sources({ selection = measured }: Readonly<{ selection?: Selection }>) {
  const filters = useVisibilityFilters();
  const visibilityQuery = useQuery({
    queryKey: ['sources-test-selection', filters.engine],
    queryFn: async () => (await selection(filters.engine)) as Visibility,
    placeholderData: keepPreviousData,
  });
  const queries = {
    workspaceId: project.workspace_id,
    projectId: project.id,
    activeRunId: visibilityQuery.data?.audit_id ?? null,
    selectedRunIds: undefined,
    topic: undefined,
    selectionReady: true,
    selectionKnown: true,
    sourceSelection: {
      cohort: filters.cohort,
      selection_mode: 'latest',
      engine: filters.engine === 'all' ? undefined : filters.engine,
    },
    visibilityQuery,
  } as unknown as SourceQueries;
  useTableFilters({ view: filters.activeTab, queries });
  const tab = filters.activeTab === 'urls' ? 'urls' : 'domains';
  return <VisibilitySources tab={tab} filters={filters} queries={queries} />;
}

function held() {
  let release = () => {};
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { done, release };
}

function readName(kind: string, params: URLSearchParams): string {
  const named = params.has('audit_id') ? 'named' : null;
  return [kind, params.get('dimension'), params.get('domain'), params.get('url'), named]
    .filter(Boolean)
    .join(' ');
}

function serveSources(reads: string[], urlsHeld: Promise<void>) {
  mswServer.use(
    http.get('/api/v1/projects/:projectId/visibility/sources/movers', ({ request }) =>
      HttpResponse.json({
        dimension: new URL(request.url).searchParams.get('dimension'),
        comparison_status: 'comparable',
        current_citations: 4,
        previous_citations: 4,
        risers: [],
        fallers: [],
      }),
    ),
    http.get('/api/v1/projects/:projectId/visibility/sources/series', ({ request }) => {
      const params = new URL(request.url).searchParams;
      reads.push(readName('series', params));
      return HttpResponse.json({
        dimension: params.get('dimension'),
        granularity: 'day',
        buckets: [],
        bucket_responses: [],
        series: [],
        other: null,
      });
    }),
    http.get('/api/v1/projects/:projectId/visibility/sources/url', ({ request }) => {
      reads.push(readName('url', new URL(request.url).searchParams));
      return new Promise<never>(() => {});
    }),
    http.get('/api/v1/projects/:projectId/visibility/sources', async ({ request }) => {
      const params = new URL(request.url).searchParams;
      const domain = params.get('domain');
      reads.push(readName('sources', params));
      if (!domain) return HttpResponse.json(sources(['harborandpine.com', 'reddit.com']));
      await urlsHeld;
      return HttpResponse.json(sources(['https://harborandpine.com/menu']));
    }),
  );
}

it('opens a domain with one sources and one series read and never shows its rows as URLs', async () => {
  const reads: string[] = [];
  const urls = held();
  serveSources(reads, urls.done);
  window.history.replaceState(null, '', '/visibility?tab=domains');
  const user = userEvent.setup();
  renderWithProviders(<Sources />, {
    projectSelection: { activeProject: project, activeProjectId: project.id, status: 'ready' },
  });

  const domainRow = await screen.findByRole('button', { name: /harborandpine\.com/u });
  const onDomains = reads.splice(0).sort();
  await user.click(domainRow);
  await waitFor(() => expect(reads).toContain('sources url harborandpine.com'));

  expect(screen.queryByText('reddit.com')).toBeNull();
  urls.release();
  expect(await screen.findByText('harborandpine.com/menu')).toBeVisible();
  expect(onDomains).toEqual(['series domain', 'sources domain']);
  expect(reads.sort()).toEqual(['series url harborandpine.com', 'sources url harborandpine.com']);
});

it('reads the sources before the selection answers, naming the selection instead of its run', async () => {
  const reads: string[] = [];
  serveSources(reads, Promise.resolve());
  const pending: Selection = () => new Promise(() => {});
  window.history.replaceState(null, '', '/visibility?tab=domains');
  renderWithProviders(<Sources selection={pending} />, {
    projectSelection: { activeProject: project, activeProjectId: project.id, status: 'ready' },
  });

  expect(await screen.findByRole('button', { name: /harborandpine\.com/u })).toBeVisible();
  expect(reads.sort()).toEqual(['series domain', 'sources domain']);
});

it('warms a hovered domain and a hovered URL so opening either asks for nothing new', async () => {
  const reads: string[] = [];
  serveSources(reads, Promise.resolve());
  window.history.replaceState(null, '', '/visibility?tab=domains');
  const user = userEvent.setup();
  renderWithProviders(<Sources />, {
    projectSelection: { activeProject: project, activeProjectId: project.id, status: 'ready' },
  });
  const domainRow = await screen.findByRole('button', { name: /harborandpine\.com/u });
  reads.splice(0);

  await user.hover(domainRow);
  await waitFor(() => expect(reads).toHaveLength(2));
  await user.click(domainRow);
  const urlRow = await screen.findByRole('button', { name: /harborandpine\.com\/menu/u });
  expect(reads.splice(0).sort()).toEqual([
    'series url harborandpine.com',
    'sources url harborandpine.com',
  ]);

  await user.hover(urlRow);
  await waitFor(() => expect(reads).toHaveLength(2));
  await user.click(urlRow);
  expect(await screen.findByText('Retrievals over time')).toBeVisible();
  expect(reads.sort()).toEqual([
    'series url https://harborandpine.com/menu',
    'url https://harborandpine.com/menu',
  ]);
});

it.each([
  ['domains', ['series domain', 'sources domain']],
  ['urls', ['series url', 'sources domain', 'sources url']],
])('opens the %s tab on the reads the route prefetch warmed', async (tab, expected) => {
  const reads: string[] = [];
  mswServer.use(
    http.get('/api/v1/*', () =>
      HttpResponse.json({ error: { message: 'not here' } }, { status: 404 }),
    ),
  );
  serveSources(reads, Promise.resolve());
  const queryClient = createAppQueryClient();
  const scope = { projectId: project.id, workspaceId: project.workspace_id };
  await prefetchRoute(queryClient, `/visibility?tab=${tab}`, scope);
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  const warmed = reads.splice(0).sort();
  window.history.replaceState(null, '', `/visibility?tab=${tab}`);
  renderWithProviders(<Sources />, {
    queryClient,
    projectSelection: { activeProject: project, activeProjectId: project.id, status: 'ready' },
  });

  expect(await screen.findByRole('button', { name: /harborandpine\.com/u })).toBeVisible();
  expect(reads).toEqual([]);
  expect(warmed).toEqual(expected);
});
