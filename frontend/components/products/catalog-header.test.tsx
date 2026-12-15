import { useQuery } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { ApiError } from '@/lib/api/errors';
import { queryKeys } from '@/lib/api/query-keys';
import { renderWithProviders, selectionAs } from '@/test/render';

import { useCatalogHeader } from './catalog-header';

const WORKSPACE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const getDashboard = vi.fn();

vi.mock('@/lib/api/site-health', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/api/site-health')>('@/lib/api/site-health');
  return { ...actual, siteHealthApi: { ...actual.siteHealthApi, createCrawl: vi.fn() } };
});

vi.mock('@/lib/api/site-health-queries', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/site-health-queries')>(
    '@/lib/api/site-health-queries',
  );
  return {
    ...actual,
    siteHealthQueries: {
      ...actual.siteHealthQueries,
      dashboard: (scope: { workspaceId: string; projectId: string }) => ({
        queryKey: actual.siteHealthQueries.dashboard(scope).queryKey,
        queryFn: () => getDashboard(),
      }),
    },
  };
});

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const DASHBOARD_KEY = queryKeys.siteHealth.dashboard({
  workspaceId: WORKSPACE_ID,
  projectId: PROJECT_ID,
});

const crawl = (overrides: Record<string, unknown> = {}) => ({
  crawl: {
    id: '44444444-4444-4444-8444-444444444444',
    status: 'partially_completed',
    analyzed_count: 49,
    visible_url_count: 50,
    total_url_count: 50,
    ...overrides,
  },
});

const catalogQuery = (overrides: Record<string, unknown> = {}) =>
  ({
    isPending: false,
    isError: false,
    refetch: vi.fn(),
    data: {
      products: [{ id: 'p1' }, { id: 'p2' }],
      product_total: 7,
      archived_total: 0,
      categories: [{ id: 'c1' }],
      projection: { applicability: 'applicable', in_flight: 0, failed: 0 },
    },
    ...overrides,
  }) as never;

function CatalogHeaderHost({
  projection,
  ...props
}: Omit<Parameters<typeof useCatalogHeader>[0], 'projection'> & {
  projection?: Parameters<typeof useCatalogHeader>[0]['projection'];
}) {
  const header = useCatalogHeader({
    ...props,
    projection: projection ?? props.query.data?.projection,
  });
  return (
    <>
      {header.actions}
      {header.notices}
    </>
  );
}

describe('CatalogHeader', () => {
  beforeEach(() => {
    getDashboard.mockReset();
    getDashboard.mockResolvedValue(crawl());
  });

  it('reports the polled projection in flight, then failures, and nothing once clean', async () => {
    const query = catalogQuery({
      data: {
        products: [],
        product_total: 0,
        archived_total: 0,
        categories: [],
        projection: { applicability: 'applicable', in_flight: 3, failed: 0 },
      },
    });
    const host = (
      in_flight: number,
      failed: number,
      applicability: 'applicable' | 'not_applicable' | 'unknown' = 'applicable',
    ) => (
      <CatalogHeaderHost
        workspaceId={WORKSPACE_ID}
        projectId={PROJECT_ID}
        query={query}
        projection={{ applicability, in_flight, failed }}
      />
    );
    const { rerender } = renderWithProviders(host(1, 1));
    expect(screen.getByText('Reading 1 crawl into the catalog')).toBeInTheDocument();
    expect(
      screen.getByText('The latest crawl could not be read into the catalog'),
    ).toBeInTheDocument();

    rerender(host(2, 0));
    expect(screen.getByText('Reading 2 crawls into the catalog')).toBeInTheDocument();

    rerender(host(0, 0));
    expect(screen.queryByText(/into the catalog/)).not.toBeInTheDocument();

    rerender(host(0, 0, 'not_applicable'));
    expect(screen.queryByText('Business model unconfirmed')).not.toBeInTheDocument();

    rerender(host(0, 0, 'unknown'));
    expect(screen.queryByText(/into the catalog/)).not.toBeInTheDocument();
    expect(screen.getByText('Business model unconfirmed')).toBeInTheDocument();
  });

  it('reads the catalog once on arrival, and again only when the analyzed count moves', async () => {
    const readCatalog = vi.fn(async () => ({
      products: [{ id: 'p1' }],
      product_total: 1,
      archived_total: 0,
      categories: [],
      projection: { applicability: 'applicable', in_flight: 0, failed: 0 },
    }));
    function LiveScreen() {
      const query = useQuery({
        queryKey: queryKeys.commerce.catalog({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID }),
        queryFn: readCatalog,
      });
      return (
        <CatalogHeaderHost
          workspaceId={WORKSPACE_ID}
          projectId={PROJECT_ID}
          query={query as never}
        />
      );
    }
    const LiveHost = ({ mounted }: { mounted: boolean }) => (mounted ? <LiveScreen /> : null);
    const { queryClient, rerender } = renderWithProviders(<LiveHost mounted />);

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Refresh from Site health' })).toBeEnabled(),
    );
    await act(async () => {});
    expect(readCatalog).toHaveBeenCalledTimes(1);

    getDashboard.mockResolvedValue(crawl({ analyzed_count: 50 }));
    await act(() => queryClient.invalidateQueries({ queryKey: DASHBOARD_KEY }));
    await waitFor(() => expect(readCatalog).toHaveBeenCalledTimes(2));

    rerender(<LiveHost mounted={false} />);
    getDashboard.mockResolvedValue(crawl({ analyzed_count: 51 }));
    queryClient.setQueryData(DASHBOARD_KEY, crawl({ analyzed_count: 51 }));
    rerender(<LiveHost mounted />);
    await waitFor(() => expect(readCatalog).toHaveBeenCalledTimes(3));
  });

  it('offers the crawl in place of Refresh until one exists', async () => {
    getDashboard.mockResolvedValue({ crawl: null });
    renderWithProviders(
      <CatalogHeaderHost
        workspaceId={WORKSPACE_ID}
        projectId={PROJECT_ID}
        query={catalogQuery()}
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Run Site health crawl' })).toBeInTheDocument(),
    );
  });

  it('gives an empty catalog its actions once, in the state block, and only to a role that runs', async () => {
    getDashboard.mockResolvedValue({ crawl: null });
    function EmptyHost() {
      const { empty } = useCatalogHeader({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        query: catalogQuery(),
        projection: { applicability: 'unknown', in_flight: 0, failed: 0 } as never,
      });
      return (
        <>
          <header>{empty.dialog}</header>
          <section aria-label="Empty">{empty.actions}</section>
          {empty.businessModelUnconfirmed ? <p>unconfirmed</p> : null}
        </>
      );
    }
    const { unmount } = renderWithProviders(<EmptyHost />, {
      projectSelection: selectionAs('member'),
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Run Site health crawl' })).toBeEnabled(),
    );
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Add products',
      'Run Site health crawl',
    ]);
    expect(screen.getByText('unconfirmed')).toBeInTheDocument();
    unmount();

    renderWithProviders(<EmptyHost />, { projectSelection: selectionAs('viewer') });
    expect(await screen.findByText('unconfirmed')).toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  it('never reads a failed Site Health read as no crawl, and Refresh reads it again', async () => {
    const { siteHealthApi } = await import('@/lib/api/site-health');
    getDashboard.mockRejectedValue(new ApiError({ message: 'Bad request', status: 400, body: '' }));
    const user = userEvent.setup();
    renderWithProviders(
      <CatalogHeaderHost
        workspaceId={WORKSPACE_ID}
        projectId={PROJECT_ID}
        query={catalogQuery()}
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Refresh again' })).toBeInTheDocument(),
    );
    expect(screen.queryByRole('button', { name: 'Run Site health crawl' })).toBeNull();
    const refresh = screen.getByRole('button', { name: 'Refresh from Site health' });

    getDashboard.mockResolvedValue(crawl());
    await user.click(refresh);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Refresh again' })).toBeNull());
    expect(siteHealthApi.createCrawl).not.toHaveBeenCalled();
  });

  it('reports a failed refresh rather than the stale "no crawl" it replaced', async () => {
    getDashboard.mockResolvedValue({ crawl: null });
    const { queryClient } = renderWithProviders(
      <CatalogHeaderHost
        workspaceId={WORKSPACE_ID}
        projectId={PROJECT_ID}
        query={catalogQuery()}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Run Site health crawl' })).toBeInTheDocument(),
    );

    getDashboard.mockRejectedValue(new ApiError({ message: 'Bad request', status: 400, body: '' }));
    await act(() => queryClient.invalidateQueries({ queryKey: DASHBOARD_KEY }));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Refresh again' })).toBeInTheDocument(),
    );
    expect(screen.queryByRole('button', { name: 'Run Site health crawl' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh from Site health' })).toBeInTheDocument();
  });

  it('leaves a failed read to the table when the table already reports one', async () => {
    getDashboard.mockRejectedValue(
      new ApiError({ message: 'Internal error', status: 500, body: '' }),
    );
    renderWithProviders(
      <CatalogHeaderHost
        workspaceId={WORKSPACE_ID}
        projectId={PROJECT_ID}
        query={catalogQuery({ isError: true, data: undefined })}
        tableReadFailed
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Refresh from Site health' })).toBeEnabled(),
    );
    expect(screen.queryByRole('button', { name: 'Refresh again' })).toBeNull();
  });
});
