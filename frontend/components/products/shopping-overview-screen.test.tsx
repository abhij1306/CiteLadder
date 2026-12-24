import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vite-plus/test';
import { screen, within } from '@testing-library/react';
import { useQuery } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';

import { mswServer } from '@/test/msw-server';
import { makeProject } from '@/test/fixtures/project';
import { renderWithProviders } from '@/test/render';
import { commerceQueries } from '@/lib/api/commerce';
import type {
  CommerceOverviewProduct,
  CommerceShoppingOverview,
} from '@citeladder/contracts/commerce-suite';

import { OverviewSections, ShoppingOverviewScreen } from './shopping-overview-screen';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const ROAD = '22222222-2222-4222-8222-222222222222';
const SOCK = '33333333-3333-4333-8333-333333333333';
const RIVAL = '44444444-4444-4444-8444-444444444444';
const CATEGORY = '55555555-5555-4555-8555-555555555555';
const FOREIGN_CATEGORY = '66666666-6666-4666-8666-666666666666';
const projectRoute = { projectSelection: { activeProject: makeProject({ id: PROJECT_ID }) } };

const product = (overrides: Partial<CommerceOverviewProduct>): CommerceOverviewProduct => ({
  holder_id: ROAD,
  kind: 'owned',
  name: 'Acme Road Runner',
  brand: 'Acme',
  visibility: 2 / 3,
  visibility_change: 0.125,
  appearances: 2,
  ordered_appearances: 2,
  win_rate: 0.5,
  position: 1.5,
  ...overrides,
});
const RIVAL_PACER = product({
  holder_id: RIVAL,
  kind: 'approved_competitor',
  name: 'Rival Pacer',
  brand: 'Rival',
  visibility_change: -0.05,
});
const SOCK_ROW = product({
  holder_id: SOCK,
  name: 'Acme Merino Sock',
  visibility: 0,
  visibility_change: 0,
  appearances: 0,
  ordered_appearances: 0,
  win_rate: null,
  position: null,
});

const OVERVIEW: CommerceShoppingOverview = {
  window_days: 30,
  category: null,
  executions: 3,
  comparison: { status: 'comparable', previous_executions: 4 },
  slots: 5,
  brands: [
    {
      brand: 'Acme',
      owned: true,
      visibility: 2 / 3,
      visibility_change: 0.25,
      appearances: 2,
      ordered_appearances: 2,
      win_rate: 0.5,
      position: 1.5,
      slots: 3,
      share_of_shelf: 0.6,
    },
  ],
  products: [product({}), RIVAL_PACER, SOCK_ROW],
  most_visible: [product({})],
  least_visible: [SOCK_ROW],
  merchants: [{ name: 'Runner Store', answers: 2, products: 1 }],
  fanout: {
    answers: 3,
    answers_with_queries: 1,
    answers_without_search: 1,
    queries: [{ query: 'best road running shoes', answers: 2 }],
  },
  category_shelf: null,
  shopping: { carousel: 2, observed: 4, share: 0.5 },
  engines: ['chatgpt'],
  trend: {
    days: [
      { date: '2026-11-01', executions: 1 },
      { date: '2026-11-08', executions: 2 },
    ],
    brands: [{ brand: 'Acme', owned: true, visibility: [1, 0.5] }],
  },
};

function Harness() {
  const query = useQuery(
    commerceQueries.overview({ workspaceId: null, projectId: PROJECT_ID }, 'window=90'),
  );
  return <OverviewSections query={query} windowDays="90" />;
}

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => mswServer.resetHandlers());
afterAll(() => mswServer.close());

function serve(overview: CommerceShoppingOverview, status = 200) {
  mswServer.use(
    http.get(`/api/v1/projects/${PROJECT_ID}/commerce/overview`, () =>
      status === 200
        ? HttpResponse.json(overview)
        : HttpResponse.json({ error: { message: 'Overview is down' } }, { status }),
    ),
  );
}

const table = (name: string) => screen.getByRole('region', { name });
const rowCells = (region: HTMLElement, name: string) =>
  within(within(region).getByText(name).closest('tr')!)
    .getAllByRole('cell')
    .map((cell) => cell.textContent);

describe('Shopping overview', () => {
  it('ranks brands with Share of Shelf, then products without it', async () => {
    serve(OVERVIEW);
    renderWithProviders(<Harness />, projectRoute);

    const ranking = await screen.findByRole('region', { name: 'Ranking' });
    expect(rowCells(ranking, 'Acme')).toEqual([
      'AcmeYou',
      '66.7%',
      '50.0%',
      '1.5',
      '60.0%',
      'up +25.0 pp',
    ]);
    const shareHead = { name: /share of shelf/i };
    expect(within(ranking).getByRole('columnheader', shareHead)).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(within(ranking).getByRole('button', { name: 'Rank: Brands' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Products' }));
    expect(within(ranking).queryByRole('columnheader', shareHead)).not.toBeInTheDocument();
    expect(rowCells(ranking, 'Rival Pacer')).toEqual([
      'Rival PacerRival · Competitor',
      '66.7%',
      '50.0%',
      '1.5',
      'down −5.0 pp',
    ]);
    expect(rowCells(ranking, 'Acme Merino Sock')).toEqual([
      'Acme Merino SockAcme',
      '0.0%',
      '—Unavailable',
      '—Unavailable',
      'no change±0 pp',
    ]);
    expect(within(ranking).getByRole('link', { name: 'Acme Road Runner' })).toHaveAttribute(
      'href',
      `/products/${ROAD}?window=90`,
    );
    expect(within(ranking).getByRole('link', { name: 'Rival Pacer' })).toHaveAttribute(
      'href',
      `/products/${RIVAL}?window=90`,
    );
  });

  it('says the change is not measured when the previous period is not comparable', async () => {
    serve({
      ...OVERVIEW,
      comparison: { status: 'changed_context', previous_executions: 4 },
      brands: OVERVIEW.brands.map((row) => ({ ...row, visibility_change: null })),
    });
    renderWithProviders(<Harness />, projectRoute);

    const ranking = await screen.findByRole('region', { name: 'Ranking' });
    expect(rowCells(ranking, 'Acme').at(-1)).toBe('—Not measured');
  });

  it('shows the extremes, merchants and fan-out queries', async () => {
    serve(OVERVIEW);
    renderWithProviders(<Harness />, projectRoute);

    await screen.findByRole('region', { name: 'Most visible' });
    expect(rowCells(table('Least visible'), 'Acme Merino Sock')).toEqual([
      'Acme Merino SockAcme',
      '0',
      '0.0%',
    ]);
    const bars = (name: string) =>
      within(screen.getByRole('list', { name }))
        .getAllByRole('listitem')
        .map((item) => item.textContent);
    expect(bars('Merchants')).toEqual(['Runner Store2']);
    expect(bars('Fan-out queries')).toEqual(['best road running shoes2']);
    const brand = within(screen.getByRole('group', { name: 'Your brand in shopping answers' }));
    expect(brand.getAllByRole('definition').map((value) => value.textContent)).toEqual([
      '66.7%',
      '60.0%',
      '50.0%',
      '1.5',
      '50.0%',
      '3',
    ]);
    expect(screen.getByRole('heading', { name: 'Brand visibility' })).toBeInTheDocument();
    expect(screen.queryByText('Category shelf')).not.toBeInTheDocument();
  });

  it('says that the latest run had no catalog, where answers would show', async () => {
    serve({ ...OVERVIEW, executions: 0, catalog_left_out: 'too_large' });
    renderWithProviders(<Harness />, projectRoute);
    expect(
      await screen.findByText(/latest run was made without your product catalog/),
    ).toBeVisible();
  });

  it('keeps unmeasured and empty states apart from zeros', async () => {
    serve({
      ...OVERVIEW,
      category: CATEGORY,
      executions: 0,
      slots: 0,
      brands: [],
      merchants: [],
      fanout: { answers: 0, answers_with_queries: 0, answers_without_search: 0, queries: [] },
      category_shelf: null,
    });
    renderWithProviders(<Harness />, projectRoute);

    const shelf = (await screen.findByText('Category shelf')).closest('section')!;
    const setUp = within(shelf).getByRole('link', { name: 'Set up its shopping prompts' });
    expect(new URL(setUp.getAttribute('href')!, 'https://app.test').pathname).toBe(
      `/products/${CATEGORY}`,
    );
    const heading = screen.getByRole('heading', {
      level: 2,
      name: 'No shopping answers in the last 30 days',
    });
    const empty = heading.closest<HTMLElement>('[data-state-block]')!;
    const generate = within(empty).getByRole('link', { name: 'Add prompts' });
    expect(
      new URL(generate.getAttribute('href')!, 'https://app.test').searchParams.get('generate'),
    ).toBe('shopping');
    expect(screen.queryByRole('region', { name: 'Ranking' })).not.toBeInTheDocument();
    expect(screen.queryByText('Acme Merino Sock')).not.toBeInTheDocument();
    expect(screen.queryByText(/0 answers ·/)).not.toBeInTheDocument();
  });
  it('reads the Shopping rate over ChatGPT answers, and no rate without one', async () => {
    serve(OVERVIEW);
    const { unmount } = renderWithProviders(<Harness />, projectRoute);
    const rate = (await screen.findByText('Shopping rate')).parentElement!.parentElement!;
    expect(rate).toHaveTextContent('50.0%');
    expect(rate).toHaveTextContent('2 of 4 ChatGPT answers');
    unmount();

    serve({
      ...OVERVIEW,
      shopping: { carousel: 0, observed: 0, share: null },
      engines: ['gemini'],
    });
    renderWithProviders(<Harness />, projectRoute);
    const unread = (await screen.findByText('Shopping rate')).parentElement!.parentElement!;
    expect(unread).toHaveTextContent('No ChatGPT answers');
    expect(unread).not.toHaveTextContent('0.0%');
  });

  it('says so when no merchant or search was captured', async () => {
    serve({
      ...OVERVIEW,
      merchants: [],
      fanout: { answers: 3, answers_with_queries: 0, answers_without_search: 3, queries: [] },
    });
    renderWithProviders(<Harness />, projectRoute);

    expect(await screen.findByText('No answer named a merchant.')).toBeInTheDocument();
    expect(
      screen.getByText('No fan-out queries were captured in these answers.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Merchants' })).toBeNull();
  });

  it('reads the category shelf from its latest Commerce run', async () => {
    serve({
      ...OVERVIEW,
      category: CATEGORY,
      category_shelf: {
        product_visibility: 0.4,
        share_of_shelf: 0.25,
        average_shelf_position: 2,
        first_position_win_rate: null,
        successful_execution_count: 5,
        recognized_slot_count: 8,
        ranked_execution_count: 0,
        measured_at: '2026-11-01T00:00:00.000Z',
      },
    });
    renderWithProviders(<Harness />, projectRoute);

    const shelf = (await screen.findByText('Category shelf')).closest('section')!;
    expect(shelf).toHaveTextContent('5 answers · 8 recommendations');
    expect(within(shelf).getByText('40.0%')).toBeInTheDocument();
    expect(within(shelf).getByText('25.0%')).toBeInTheDocument();
    expect(within(shelf).getByText('2.0')).toBeInTheDocument();
    expect(within(shelf).getByText('Unavailable')).toBeInTheDocument();
    expect(within(shelf).queryByText('Not measured')).not.toBeInTheDocument();
  });

  it('reads a category another project owns as no category', async () => {
    const asked: string[] = [];
    mswServer.use(
      http.get(`/api/v1/projects/${PROJECT_ID}/commerce/catalog`, () =>
        HttpResponse.json({
          products: [],
          product_total: 3,
          archived_total: 0,
          categories: [{ id: CATEGORY, name: 'Road', parent_id: null, product_count: 2 }],
          projection: { applicability: 'applicable', in_flight: 0, failed: 0 },
        }),
      ),
      http.get(`/api/v1/projects/${PROJECT_ID}/commerce/overview`, ({ request }) => {
        asked.push(new URL(request.url).search);
        return HttpResponse.json(OVERVIEW);
      }),
    );
    renderWithProviders(<ShoppingOverviewScreen />, {
      ...projectRoute,
      initialEntries: [`/products/overview?project=${PROJECT_ID}&category=${FOREIGN_CATEGORY}`],
    });

    await screen.findByRole('region', { name: 'Ranking' });
    expect(asked).toEqual(['?window=30']);
  });

  it('reports a failed read as an error, not an empty overview', async () => {
    serve(OVERVIEW, 404);
    renderWithProviders(<Harness />, projectRoute);

    expect(await screen.findByText('Overview is down')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Ranking' })).not.toBeInTheDocument();
  });
});
