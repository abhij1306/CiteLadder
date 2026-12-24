import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vite-plus/test';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';

import { mswServer } from '@/test/msw-server';
import { makeProject } from '@/test/fixtures/project';
import { chooseFilterOption } from '@/test/all-filters';
import { renderWithProviders, selectionAs, type TestRole } from '@/test/render';
import type { CommerceProductDetail } from '@citeladder/contracts/commerce-suite';

import { ProductDetailScreen } from './product-detail-screen';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const ROAD = '22222222-2222-4222-8222-222222222222';
const RIVAL = '44444444-4444-4444-8444-444444444444';
const CATEGORY = '55555555-5555-4555-8555-555555555555';
const TASK = '66666666-6666-4666-8666-666666666666';
const AUDIT = '77777777-7777-4777-8777-777777777777';
const ACTION = '88888888-8888-4888-8888-888888888888';
const PROMPT = '99999999-9999-4999-8999-999999999999';
const projectRoute = { projectSelection: { activeProject: makeProject({ id: PROJECT_ID }) } };
const base = `/api/v1/projects/${PROJECT_ID}/commerce`;

const ROAD_DETAIL: CommerceProductDetail = {
  window_days: 90,
  ranks: { best: 1, median: 2, worst: 3 },
  executions: 4,
  revenue_currency: 'USD',
  product: {
    holder_id: ROAD,
    kind: 'owned',
    name: 'Acme Road Runner',
    brand: 'Acme',
    url: 'https://shop.example/products/road',
    category_ids: [],
    visibility: 0.75,
    appearances: 3,
    ordered_appearances: 3,
    win_rate: null,
    position: 4 / 3,
    mentioned_price: { median: null, currency: 'USD', quoted: 0, other_currency: 0 },
    rating: { median: 4.8, reviews: 537 },
    catalog_price: { min: 120, max: 120, list: null, currency: 'USD' },
    catalog_rating: null,
    merchants: [],
    feed: {
      gtin: false,
      brand: true,
      description_chars: 31,
      category_depth: 1,
      image_count: null,
    },
    ai_revenue: 40,
    merchant_issues: null,
    description: 'A daily trainer for road miles.',
    image_url: null,
    catalog: {
      lifecycle_state: 'active',
      price: 120,
      currency: 'USD',
      sku: 'RR-1',
      gtin: '',
      mpn: '',
      image_url: '',
      categories: ['Road'],
    },
  },
  merchant_center: null,
  competing: [
    {
      holder_id: RIVAL,
      kind: 'approved_competitor',
      name: 'Rival Pacer',
      brand: 'Rival',
      shared: 2,
      ahead: 1,
      position: 1.5,
      ranks: { best: 1, median: 1.5, worst: 2 },
      rating: { median: 4.5, reviews: null },
    },
  ],
  merchants: [{ name: 'Runner Store', count: 2 }],
  sources: [
    {
      url: 'https://reviews.example/best-road',
      title: 'Best road shoes',
      domain: 'reviews.example',
      count: 1,
    },
  ],
  fan_out_queries: [],
  prompts: [
    {
      prompt_id: PROMPT,
      text: 'best running shoes for road',
      executions: 4,
      appearances: 3,
      visibility: 0.75,
      win_rate: null,
      position: 4 / 3,
    },
  ],
  answers: [
    {
      task_id: TASK,
      audit_id: AUDIT,
      prompt_id: PROMPT,
      prompt_text: 'best running shoes for road',
      engine: 'chatgpt',
      completed_at: '2026-11-01T00:00:00Z',
      rank: 2,
      outcome: 'lost',
    },
  ],
  answer_total: 3,
  trend: [
    { date: '2026-10-30', executions: 2, appearances: 1, visibility: 0.5, win_rate: 0 },
    { date: '2026-11-01', executions: 2, appearances: 2, visibility: 1, win_rate: 0.5 },
  ],
  rank_split: { first: 1, second: 1, third: 1, lower: 0 },
  actions: [{ id: ACTION, title: 'Add the missing price', status: 'open' }],
};

const requested: string[] = [];

function serve(detail: Record<string, CommerceProductDetail>) {
  mswServer.use(
    http.get(`${base}/catalog`, () =>
      HttpResponse.json({
        products: [],
        product_total: 0,
        archived_total: 0,
        categories: [{ id: CATEGORY, name: 'Road', parent_id: null, product_count: 1 }],
        projection: { applicability: 'applicable', in_flight: 0, failed: 0 },
      }),
    ),
    http.get(`${base}/catalog/projection`, () =>
      HttpResponse.json({ applicability: 'applicable', in_flight: 0, failed: 0 }),
    ),
    http.get(`${base}/competitors`, () => HttpResponse.json([])),
    http.get(`${base}/competitors/discoveries`, () => HttpResponse.json([])),
    http.get(`${base}/buyer-prompts`, () => HttpResponse.json([])),
    http.get('/api/v1/prompt-sets', () => HttpResponse.json({ detail: 'n/a' }, { status: 404 })),
    http.get(`${base}/products/:holder`, ({ params, request }) => {
      requested.push(new URL(request.url).search);
      const found = detail[String(params.holder)];
      return found
        ? HttpResponse.json(found)
        : HttpResponse.json(
            {
              error: {
                code: 'commerce_not_found',
                message: 'Product not found',
                request_id: 'req-1',
                retryable: false,
              },
            },
            { status: 404 },
          );
    }),
  );
}

function renderAt(path: string, role: TestRole = 'owner') {
  window.history.replaceState(null, '', path);
  return renderWithProviders(
    <Routes>
      <Route path="/products/:targetId" element={<ProductDetailScreen />} />
    </Routes>,
    {
      projectSelection: { ...selectionAs(role), ...projectRoute.projectSelection },
      initialEntries: [path],
    },
  );
}

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => {
  mswServer.resetHandlers();
  requested.length = 0;
});
afterAll(() => mswServer.close());

describe('ProductDetailScreen', () => {
  it('shows a catalog product’s metrics in one row, then what the prompt runs said about it', async () => {
    serve({ [ROAD]: ROAD_DETAIL });
    renderAt(`/products/${ROAD}?window=90`);

    expect(await screen.findByRole('heading', { name: 'Acme Road Runner' })).toBeInTheDocument();
    expect(requested).toEqual(['?window=90']);
    expect(screen.getByRole('link', { name: /shop\.example/ })).toHaveAttribute(
      'href',
      'https://shop.example/products/road',
    );
    expect(screen.getByText('A daily trainer for road miles.')).toBeVisible();
    const kpis = within(screen.getByRole('group', { name: 'Product metrics' }));
    expect(kpis.getAllByRole('term').map((label) => label.textContent)).toEqual(
      ['Visibility', 'Win rate', 'Position', 'Appearances', 'Mentioned price', 'Rating'].map(
        (label) => expect.stringMatching(new RegExp(`^${label}`)),
      ),
    );
    expect(kpis.getByText('75.0%')).toBeInTheDocument();
    const facts = within(screen.getByLabelText('Key catalog facts'));
    expect(facts.getByText('$120.00')).toBeInTheDocument();
    expect(facts.getByText('RR-1')).toBeInTheDocument();
    expect(kpis.getByText('None')).toBeInTheDocument();
    expect(kpis.getByText('4.8 (537 reviews)')).toBeInTheDocument();

    const [rival] = screen.getAllByRole('link', { name: 'Rival Pacer' });
    expect(new URL(rival!.getAttribute('href')!, 'https://app.test').pathname).toBe(
      `/products/${RIVAL}`,
    );
    const items = (name: string) =>
      within(screen.getByRole('list', { name }))
        .getAllByRole('listitem')
        .map((item) => item.textContent);
    expect(items('Competing products')).toEqual(['Rival Pacer4.566.7%']);
    expect(items('Ranked prompt runs by the rank it held')).toEqual([
      '#133.3% · 1',
      '#233.3% · 1',
      '#333.3% · 1',
      '#4 or lower0.0% · 0',
    ]);
    expect(items('Merchants')).toEqual(['Runner Store2']);
    const positions = within(
      screen.getByRole('figure', { name: 'Best, median and worst rank of each product' }),
    );
    expect(
      positions.getByText('Acme Road Runner: best #1, median #2, worst #3'),
    ).toBeInTheDocument();
    expect(positions.getByText('Rival Pacer: best #1, median #1.5, worst #2')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Best road shoes/ })).toHaveAttribute(
      'href',
      'https://reviews.example/best-road',
    );
    expect(
      screen.getByText('No fan-out queries were captured in the prompt runs that named it.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Visibility and win rate' })).toBeInTheDocument();
    const byEngine = within(screen.getByRole('region', { name: 'By engine' }));
    expect(byEngine.getAllByRole('cell').map((cell) => cell.textContent)).toEqual(
      expect.arrayContaining(['0.0%', '2.0']),
    );
    expect(screen.queryByRole('button', { name: 'Find competitors' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Setup' })).toBeNull();
  });

  it.each([
    [
      40,
      0,
      '0.0%',
      'Not named in the last 30 days',
      'None of the 40 prompt runs checked named it.',
    ],
    [
      0,
      null,
      'Not measured',
      'No prompt runs in the last 30 days',
      'Nothing was checked, so its visibility is not measured.',
    ],
  ])(
    'tells a product no run named from one no run checked: %i runs',
    async (executions, visibility, shown, title, found) => {
      serve({
        [ROAD]: {
          ...ROAD_DETAIL,
          window_days: 30,
          executions,
          product: { ...ROAD_DETAIL.product, visibility, appearances: 0 },
          answers: [],
          answer_total: 0,
          prompts: [],
          trend: executions
            ? [{ date: '2026-11-01', executions, appearances: 0, visibility, win_rate: null }]
            : [],
        },
      });
      renderAt(`/products/${ROAD}`);

      expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
      expect(screen.getByText(found)).toBeInTheDocument();
      const kpis = within(screen.getByRole('group', { name: 'Product metrics' }));
      expect(kpis.getByText(shown)).toBeInTheDocument();
      expect(kpis.getAllByRole('definition').map((value) => value.textContent)[2]).toBe(
        String(executions),
      );
      expect(screen.queryAllByText(/came from a prompt written for/)).toHaveLength(
        executions ? 1 : 0,
      );
      expect(
        within(screen.getByLabelText('Catalog completeness')).getByText('31'),
      ).toBeInTheDocument();
    },
  );

  it('lists its prompts on their own tab, opens a prompt into its answers, and its catalog record on another', async () => {
    serve({ [ROAD]: ROAD_DETAIL });
    renderAt(`/products/${ROAD}`);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('tab', { name: 'Prompts' }));
    const prompts = within(screen.getByRole('region', { name: 'Prompts' }));
    expect(
      within(prompts.getByRole('row', { name: /best running shoes for road/ }))
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ).toEqual(expect.arrayContaining(['75.0%', '3 of 4']));
    expect(screen.queryByRole('region', { name: 'Chats' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Competing products' })).toBeNull();

    await user.click(prompts.getByRole('button', { name: 'best running shoes for road' }));
    const drawer = within(
      await screen.findByRole('dialog', { name: 'best running shoes for road' }),
    );
    expect(drawer.getByText('Newest 1 of 3 answers')).toBeInTheDocument();
    expect(drawer.getByRole('button', { name: /^Open the .+ answer from / })).toBeInTheDocument();
    expect(drawer.getAllByRole('row').at(-1)).toHaveTextContent('#2');
    await user.keyboard('{Escape}');

    await user.click(screen.getByRole('tab', { name: 'Catalog' }));
    const listing = within(screen.getByLabelText('Catalog listing'));
    expect(listing.getByText('RR-1')).toBeInTheDocument();
    expect(listing.getByText('Road')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Add the missing price' })).toBeInTheDocument();
    const agent = screen
      .getAllByRole('link', { name: /^Work with agent/ })
      .map((link) => new URL(link.getAttribute('href')!, 'https://app.test').searchParams);
    expect(agent.map((params) => params.get('action_id'))).toEqual([null, ACTION]);
    expect(agent[0]!.get('target_url')).toBe('https://shop.example/products/road');
  });

  it.each([
    [{ products_read: 9500 }, 1],
    [null, 0],
  ])('says when a sync stopped before reaching the product: %j', async (partial, shown) => {
    const connection = '33333333-3333-4333-8333-333333333333';
    const { workspace_id } = makeProject({ id: PROJECT_ID });
    const dates = { created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z' };
    const source = { workspace_id, provider: 'merchant_center', ...dates };
    let mappingReads = 0;
    serve({ [ROAD]: { ...ROAD_DETAIL, merchant_center: { kind: 'not_synced' } } });
    mswServer.use(
      http.get('/api/v1/integrations', () =>
        HttpResponse.json([
          {
            ...source,
            id: connection,
            grant_id: ACTION,
            label: 'Merchant Center',
            account_ref: '424242',
            grant_status: 'connected',
            granted_scopes: [],
            last_synced_at: null,
          },
        ]),
      ),
      http.get(`/api/v1/integrations/${connection}/mappings`, () => {
        mappingReads += 1;
        return HttpResponse.json([
          {
            ...source,
            id: AUDIT,
            connection_id: connection,
            property_ref: '424242',
            project_id: PROJECT_ID,
            status: 'active',
            partial_catalog: partial,
          },
        ]);
      }),
    );
    renderAt(`/products/${ROAD}?window=90`);
    await userEvent.setup().click(await screen.findByRole('tab', { name: 'Catalog' }));
    await waitFor(() => expect(mappingReads).toBe(1));
    const message =
      'Not reached: the latest sync read 9,500 products, then stopped at the catalog limit.';
    await waitFor(() => expect(screen.queryAllByText(message)).toHaveLength(shown));
  });

  it('opens a prompt into the answers with its id, even under an older wording, and says when they are older than the loaded ones', async () => {
    const older = { ...ROAD_DETAIL.prompts[0]!, prompt_id: null, text: 'trail shoes under 100' };
    const edited = { ...ROAD_DETAIL.answers[0]!, prompt_text: 'road shoes, first wording' };
    serve({
      [ROAD]: { ...ROAD_DETAIL, prompts: [...ROAD_DETAIL.prompts, older], answers: [edited] },
    });
    renderAt(`/products/${ROAD}?tab=prompts`);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'best running shoes for road' }));
    const road = within(await screen.findByRole('dialog', { name: 'best running shoes for road' }));
    expect(road.getAllByRole('row').at(-1)).toHaveTextContent('#2');
    await user.keyboard('{Escape}');

    await user.click(screen.getByRole('button', { name: 'trail shoes under 100' }));
    const drawer = within(await screen.findByRole('dialog', { name: 'trail shoes under 100' }));
    expect(drawer.getByText('Not in the newest 1 answers.')).toBeInTheDocument();
    expect(drawer.queryByText(/^Newest/)).toBeNull();
  });

  it('shows a viewer the product without a control to change it', async () => {
    serve({ [ROAD]: ROAD_DETAIL });
    renderAt(`/products/${ROAD}`, 'viewer');

    expect(await screen.findByRole('heading', { name: 'Acme Road Runner' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Catalog' })).toBeInTheDocument();
    for (const name of ['Edit product', 'Archive'])
      expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('reads the chosen window again when the reader changes it', async () => {
    serve({ [ROAD]: ROAD_DETAIL });
    renderAt(`/products/${ROAD}`);

    const user = userEvent.setup();
    await screen.findByRole('heading', { name: 'Acme Road Runner' });
    await chooseFilterOption(user, 'Period', 'Last 7 days');
    await waitFor(() => expect(requested).toEqual(['?window=30', '?window=7']));
  });

  it('gives a competitor its metrics without catalog setup', async () => {
    serve({
      [RIVAL]: {
        ...ROAD_DETAIL,
        product: {
          ...ROAD_DETAIL.product,
          holder_id: RIVAL,
          kind: 'approved_competitor',
          name: 'Rival Pacer',
          catalog: null,
          feed: null,
        },
        actions: [],
      },
    });
    renderAt(`/products/${RIVAL}`);

    expect(await screen.findByRole('heading', { name: 'Rival Pacer' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Product metrics' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Catalog' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Competing products' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit product' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /to tracking/ })).not.toBeInTheDocument();
    expect(screen.getByText('A daily trainer for road miles.')).toBeVisible();
  });

  it('saves only the edited fields of a catalog product', async () => {
    serve({ [ROAD]: ROAD_DETAIL });
    const sent: unknown[] = [];
    mswServer.use(
      http.patch(`${base}/products/:holder`, async ({ request }) => {
        sent.push(await request.json());
        return HttpResponse.json({
          id: ROAD,
          canonical_url: 'https://shop.example/products/road',
          name: 'Acme Road Runner 2',
          brand: 'Acme',
          category_ids: [],
        });
      }),
    );
    renderAt(`/products/${ROAD}`);

    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Edit product' }));
    const name = await screen.findByRole('textbox', { name: /Name/ });
    expect(name).toHaveValue('Acme Road Runner');
    await user.clear(name);
    await user.type(name, 'Acme Road Runner 2');
    const price = screen.getByRole('textbox', { name: 'Price' });
    await user.clear(price);
    await user.type(price, '99.5');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(sent).toEqual([{ name: 'Acme Road Runner 2', price: 99.5 }]));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument(),
    );
  });

  it('keeps the record the drawer opened on when the page refetches under it', async () => {
    serve({ [ROAD]: ROAD_DETAIL });
    const sent: unknown[] = [];
    mswServer.use(
      http.patch(`${base}/products/:holder`, async ({ request }) => {
        sent.push(await request.json());
        return HttpResponse.json({
          id: ROAD,
          canonical_url: 'https://shop.example/products/road',
          name: 'Renamed elsewhere',
          brand: 'Acme',
          category_ids: [],
        });
      }),
    );
    const { queryClient } = renderAt(`/products/${ROAD}`);

    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Edit product' }));
    const price = await screen.findByRole('textbox', { name: 'Price' });
    await user.clear(price);
    await user.type(price, '99.5');
    let refetched = 0;
    mswServer.use(
      http.get(`${base}/products/:holder`, () => {
        refetched += 1;
        return HttpResponse.json({
          ...ROAD_DETAIL,
          product: { ...ROAD_DETAIL.product, name: 'Renamed elsewhere' },
        });
      }),
    );
    await queryClient.invalidateQueries();
    await waitFor(() => expect(refetched).toBeGreaterThan(0));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(sent).toEqual([{ price: 99.5 }]));
  });

  it('shows an archived product as archived and restores it', async () => {
    serve({
      [ROAD]: {
        ...ROAD_DETAIL,
        product: {
          ...ROAD_DETAIL.product,
          catalog: { ...ROAD_DETAIL.product.catalog!, lifecycle_state: 'archived' },
        },
      },
    });
    const sent: unknown[] = [];
    mswServer.use(
      http.put(`${base}/products/:holder/lifecycle`, async ({ request }) => {
        sent.push(await request.json());
        return HttpResponse.json({
          id: ROAD,
          canonical_url: 'https://shop.example/products/road',
          name: 'Acme Road Runner',
          brand: 'Acme',
          category_ids: [],
        });
      }),
    );
    renderAt(`/products/${ROAD}`);

    expect(await screen.findByText('Archived')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(sent).toEqual([{ lifecycle_state: 'active' }]));
  });

  it('adds a product the answers showed to tracking', async () => {
    serve({
      [RIVAL]: {
        ...ROAD_DETAIL,
        product: {
          ...ROAD_DETAIL.product,
          holder_id: RIVAL,
          kind: 'ai_observed_competitor',
          name: 'Rival Pacer',
          catalog: null,
        },
        actions: [],
      },
    });
    const sent: unknown[] = [];
    mswServer.use(
      http.patch(`${base}/competitors/:id`, async ({ params, request }) => {
        sent.push([params.id, await request.json()]);
        return HttpResponse.json({
          id: RIVAL,
          target_kind: 'product',
          target_id: ROAD,
          canonical_url: 'https://rival.example/pacer',
          product_name: 'Rival Pacer',
          brand_name: 'Rival',
          evidence: {},
          source_kind: 'ai_observed',
          state: 'approved',
          decision_at: '2026-11-11T00:00:00Z',
        });
      }),
    );
    renderAt(`/products/${RIVAL}`);

    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: 'Add Rival Pacer to tracking' }));
    await waitFor(() => expect(sent).toEqual([[RIVAL, { decision: 'approved' }]]));
  });

  it('opens a category’s setup and reports an unknown product as not found', async () => {
    serve({});
    const category = renderAt(`/products/${CATEGORY}`);
    expect(await screen.findByRole('heading', { name: 'Road' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Shopping prompts matrix' })).toBeInTheDocument();
    expect(requested).toEqual([]);
    category.unmount();

    renderAt(`/products/${RIVAL}`);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });
});
