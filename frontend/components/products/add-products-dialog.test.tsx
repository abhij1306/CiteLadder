import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vite-plus/test';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { mswServer } from '@/test/msw-server';
import { makeProject } from '@/test/fixtures/project';
import { renderWithProviders } from '@/test/render';

import { AddProductsDialog } from './add-products-dialog';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const IMPORT_ID = '22222222-2222-4222-8222-222222222222';
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333';
const base = `/api/v1/projects/${PROJECT_ID}/commerce`;
const projectRoute = { projectSelection: { activeProject: makeProject({ id: PROJECT_ID }) } };

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => mswServer.resetHandlers());
afterAll(() => mswServer.close());

const STAGE = {
  import_id: IMPORT_ID,
  source_format: 'csv',
  source_label: 'catalog.csv',
  products: 2,
  rejected: 1,
  categories: [
    {
      key: 'footwear',
      name: 'Footwear',
      parent_key: null,
      depth: 0,
      product_count: 2,
      existing: true,
    },
    {
      key: 'running',
      name: 'Running',
      parent_key: 'footwear',
      depth: 1,
      product_count: 2,
      existing: false,
    },
    { key: 'sale', name: 'Sale', parent_key: null, depth: 0, product_count: 1, existing: false },
  ],
  result: null,
};
const RESULT = {
  import_id: IMPORT_ID,
  created: 1,
  updated: 1,
  unchanged: 0,
  rejected: 1,
  row_outcomes: [
    {
      row_number: 4,
      status: 'rejected',
      product_id: null,
      error_code: 'invalid_row',
      detail: 'title is required',
    },
    { row_number: 2, status: 'created', product_id: PRODUCT_ID, error_code: '', detail: '' },
    { row_number: 3, status: 'updated', product_id: PRODUCT_ID, error_code: '', detail: '' },
  ],
};

function recordStages() {
  const staged: unknown[] = [];
  mswServer.use(
    http.post(`${base}/catalog/imports`, async ({ request }) => {
      staged.push(await request.json());
      return HttpResponse.json(STAGE, { status: 201 });
    }),
  );
  return staged;
}

function open() {
  return renderWithProviders(
    <AddProductsDialog workspaceId="ws" projectId={PROJECT_ID} open onOpenChange={() => {}} />,
    projectRoute,
  );
}

const CONNECTION = '44444444-4444-4444-8444-444444444444';
const RUN = '55555555-5555-4555-8555-555555555555';
const bigCommerceStore = {
  id: CONNECTION,
  workspace_id: '66666666-6666-4666-8666-666666666666',
  grant_id: '77777777-7777-4777-8777-777777777777',
  provider: 'bigcommerce',
  label: 'Acme Store',
  account_ref: 'abc123',
  grant_status: 'connected',
  granted_scopes: [],
  last_synced_at: null,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
};

describe('AddProductsDialog', () => {
  it('stages a CSV, applies the confirmed category tree, and lists rejected rows first with reasons', async () => {
    const staged = recordStages();
    const applied: unknown[] = [];
    mswServer.use(
      http.post(`${base}/catalog/imports/${IMPORT_ID}/apply`, async ({ request }) => {
        applied.push(await request.json());
        return HttpResponse.json(RESULT);
      }),
    );
    open();
    await userEvent.setup().click(screen.getByRole('tab', { name: 'CSV' }));
    const file = new File(['title,brand\nShoe,Acme\n'], 'catalog.csv', { type: 'text/csv' });
    fireEvent.change(screen.getByLabelText('CSV file'), { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: 'Review categories' }));

    const tree = await screen.findByRole('list', { name: 'Proposed categories' });
    expect(staged).toEqual([
      { source: 'csv', content: 'title,brand\nShoe,Acme\n', filename: 'catalog.csv' },
    ]);
    expect(
      screen.getByText('2 products ready from catalog.csv; 1 row cannot be imported.'),
    ).toBeVisible();
    fireEvent.click(within(tree).getByRole('checkbox', { name: 'Footwear (2 products)' }));
    expect(within(tree).getByRole('checkbox', { name: 'Running (2 products)' })).not.toBeChecked();
    expect(within(tree).getByRole('checkbox', { name: 'Sale (1 product)' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Import 2 products' }));

    const rows = await screen.findByRole('list', { name: 'Rows' });
    expect(applied).toEqual([{ excluded_categories: ['footwear', 'running'] }]);
    expect(screen.getByLabelText('Import results')).toHaveTextContent(
      '1 added, 1 updated, 0 unchanged, 1 rejected',
    );
    expect(
      within(rows)
        .getAllByRole('listitem')
        .map((row) => row.textContent),
    ).toEqual(['Row 4Rejectedtitle is required', 'Row 2Added', 'Row 3Updated']);
  });

  it('reads a Shopify store by its domain and shows why a store cannot be imported', async () => {
    const staged: unknown[] = [];
    mswServer.use(
      http.post(`${base}/catalog/imports`, async ({ request }) => {
        staged.push(await request.json());
        return HttpResponse.json(
          {
            error: {
              code: 'commerce_store_not_allowed',
              message: "Only the project's own domains or a .myshopify.com store can be imported",
            },
          },
          { status: 422 },
        );
      }),
    );
    open();
    expect(screen.getByRole('button', { name: 'Review categories' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Store domain'), {
      target: { value: ' rival.example ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review categories' }));

    await waitFor(() => expect(staged).toEqual([{ source: 'shopify', store: 'rival.example' }]));
    expect(await screen.findByText(/myshopify\.com store can be imported/)).toBeVisible();
  });

  it('says how many categories a full project leaves out', async () => {
    mswServer.use(
      http.post(`${base}/catalog/imports`, () =>
        HttpResponse.json({ ...STAGE, categories_left_out: 1200 }, { status: 201 }),
      ),
    );
    open();
    fireEvent.change(screen.getByLabelText('Store domain'), {
      target: { value: 'shop.example' },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Review categories' }));
    expect(
      await screen.findByText(
        /The 1200 with the fewest products are left out, even if you untick others/u,
      ),
    ).toBeVisible();
  });
  it('shows the earlier results when the same content was imported before', async () => {
    mswServer.use(
      http.post(`${base}/catalog/imports`, () =>
        HttpResponse.json({ ...STAGE, result: RESULT }, { status: 201 }),
      ),
    );
    open();
    fireEvent.change(screen.getByLabelText('Store domain'), {
      target: { value: 'acme.myshopify.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review categories' }));

    expect(
      await screen.findByText('This content was imported before; these are its results.'),
    ).toBeVisible();
    expect(screen.getByLabelText('Import results')).toHaveTextContent('1 added, 1 updated');
  });

  it('says that only part of a large store was read and how to add the rest', async () => {
    mswServer.use(
      http.post(`${base}/catalog/imports`, () =>
        HttpResponse.json(
          { ...STAGE, source_format: 'shopify', partial_catalog: { products_read: 10_000 } },
          { status: 201 },
        ),
      ),
    );
    open();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Store domain'), 'shop.example.com');
    await user.click(screen.getByRole('button', { name: 'Review categories' }));
    expect(
      await screen.findByText(/^Only the first 10,000 products of this store were read/u),
    ).toHaveTextContent('upload them as CSV files');
  });

  it('refuses a Windows-1252 feed with guidance and sends nothing to the server', async () => {
    const staged = recordStages();
    open();
    await userEvent.setup().click(screen.getByRole('tab', { name: 'Merchant Center feed' }));
    const bytes = new Uint8Array([
      ...new TextEncoder().encode('title,brand\nCaf'),
      0xe9,
      ...new TextEncoder().encode(',Acme\n'),
    ]);
    fireEvent.change(screen.getByLabelText('Feed file (TSV, CSV, XML or JSON)'), {
      target: { files: [new File([bytes], 'feed.csv', { type: 'text/csv' })] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Review categories' }));

    expect(
      await screen.findByText('This file is not UTF-8 text. Save as CSV UTF-8 and upload again.'),
    ).toBeVisible();
    expect(staged).toEqual([]);
  });

  it('drops a file still being read when the person switches source', async () => {
    const staged = recordStages();
    open();
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: 'CSV' }));
    let finishRead!: (bytes: ArrayBuffer) => void;
    const file = new File(['title,brand\nShoe,Acme\n'], 'catalog.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: () =>
        new Promise<ArrayBuffer>((resolve) => {
          finishRead = resolve;
        }),
    });
    fireEvent.change(screen.getByLabelText('CSV file'), { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: 'Review categories' }));
    await user.click(screen.getByRole('tab', { name: 'Shopify store' }));
    finishRead(new TextEncoder().encode('title,brand\nShoe,Acme\n').buffer);

    await user.type(screen.getByLabelText('Store domain'), 'shop.example.com');
    await user.click(screen.getByRole('button', { name: 'Review categories' }));
    await screen.findByRole('list', { name: 'Proposed categories' });
    expect(staged).toEqual([{ source: 'shopify', store: 'shop.example.com' }]);
  });

  it('stages the file once when Review categories is clicked twice', async () => {
    const staged = recordStages();
    open();
    await userEvent.setup().click(screen.getByRole('tab', { name: 'CSV' }));
    const file = new File(['title,brand\nShoe,Acme\n'], 'catalog.csv', { type: 'text/csv' });
    fireEvent.change(screen.getByLabelText('CSV file'), { target: { files: [file] } });
    const review = screen.getByRole('button', { name: 'Review categories' });
    fireEvent.click(review);
    fireEvent.click(review);

    await screen.findByRole('list', { name: 'Proposed categories' });
    expect(staged).toEqual([
      { source: 'csv', content: 'title,brand\nShoe,Acme\n', filename: 'catalog.csv' },
    ]);
  });

  it('stages a connected BigCommerce store and re-syncs the store this project syncs from', async () => {
    const staged = recordStages();
    const synced: unknown[] = [];
    mswServer.use(
      http.get('/api/v1/integrations', () => HttpResponse.json([bigCommerceStore])),
      http.get(`${base}/catalog/store-sync`, () =>
        HttpResponse.json({
          connection_id: CONNECTION,
          store_hash: 'abc123',
          sync: {
            id: RUN,
            status: 'succeeded',
            error_code: '',
            created_at: '2026-12-04T00:00:00Z',
            completed_at: '2026-12-04T00:01:00Z',
          },
          last_import: {
            ...RESULT,
            created: 0,
            updated: 2,
            unchanged: 5,
            rejected: 0,
            applied_at: '2026-12-04T00:01:00Z',
            products_without_categories: 3,
          },
        }),
      ),
      http.post(`/api/v1/integrations/${CONNECTION}/sync`, async ({ request }) => {
        synced.push(await request.json());
        return HttpResponse.json(
          { sync_run_id: RUN, connection_id: CONNECTION, status: 'queued' },
          { status: 202 },
        );
      }),
      http.post(`/api/v1/integrations/${CONNECTION}/run`, () => HttpResponse.json(null)),
    );
    open();
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: 'BigCommerce' }));

    expect(await screen.findByLabelText('Last sync results')).toHaveTextContent(
      '0 added, 2 updated, 5 unchanged, 0 rejected',
    );
    expect(screen.getByText(/3 products went in without them/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Re-sync' }));
    await waitFor(() => expect(synced).toEqual([{ project_id: PROJECT_ID }]));
    await user.click(screen.getByRole('button', { name: 'Review categories' }));
    await screen.findByRole('list', { name: 'Proposed categories' });
    expect(staged).toEqual([{ source: 'bigcommerce', connection_id: CONNECTION }]);
  });

  it('says when a store sync can run again after the daily import limit', async () => {
    mswServer.use(
      http.get('/api/v1/integrations', () => HttpResponse.json([bigCommerceStore])),
      http.get(`${base}/catalog/store-sync`, () =>
        HttpResponse.json({
          connection_id: CONNECTION,
          store_hash: 'abc123',
          sync: {
            id: RUN,
            status: 'failed',
            error_code: 'workspace_usage_limit_exceeded',
            created_at: '2026-12-04T00:00:00Z',
            completed_at: '2026-12-04T00:01:00Z',
          },
          last_import: null,
        }),
      ),
    );
    open();
    await userEvent.setup().click(screen.getByRole('tab', { name: 'BigCommerce' }));
    expect(await screen.findByText('Sync failed')).toBeInTheDocument();
    expect(
      screen.getByText(
        'The daily limit for catalog imports is reached. Try again after midnight UTC.',
      ),
    ).toBeInTheDocument();
  });

  it.each([
    ['provider_rate_limited', 'BigCommerce is limiting requests. Re-sync in a few minutes.'],
    ['provider_api_error', 'The store could not be read. Re-sync in a few minutes.'],
    ['catalog_empty', 'The store has no visible products to import.'],
    [
      'store_not_found',
      'This store is closed or has moved. Check it in BigCommerce, then re-sync, or disconnect it in Settings and connect the new store.',
    ],
  ])('says why a store sync failed with %s', async (error_code, message) => {
    mswServer.use(
      http.get('/api/v1/integrations', () => HttpResponse.json([bigCommerceStore])),
      http.get(`${base}/catalog/store-sync`, () =>
        HttpResponse.json({
          connection_id: CONNECTION,
          store_hash: 'abc123',
          sync: {
            id: RUN,
            status: 'failed',
            error_code,
            created_at: '2026-12-04T00:00:00Z',
            completed_at: '2026-12-04T00:01:00Z',
          },
          last_import: null,
        }),
      ),
    );
    open();
    await userEvent.setup().click(screen.getByRole('tab', { name: 'BigCommerce' }));
    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it('offers to reconnect a store whose token was refused, keeping its hash', async () => {
    const sent: unknown[] = [];
    mswServer.use(
      http.get('/api/v1/integrations', () =>
        HttpResponse.json([{ ...bigCommerceStore, grant_status: 'needs_reauth' }]),
      ),
      http.get(`${base}/catalog/store-sync`, () => HttpResponse.json(null)),
      http.post('/api/v1/integrations/bigcommerce', async ({ request }) => {
        sent.push(await request.json());
        return HttpResponse.json(bigCommerceStore, { status: 201 });
      }),
    );
    const ue = userEvent.setup();
    open();
    await ue.click(screen.getByRole('tab', { name: 'BigCommerce' }));
    expect(await screen.findByText('Acme Store needs a new access token.')).toBeInTheDocument();
    expect(screen.queryByText('No BigCommerce store is connected.')).toBeNull();
    await ue.click(screen.getByRole('button', { name: 'Reconnect Acme Store' }));
    const dialog = await screen.findByRole('dialog', { name: 'Reconnect Acme Store' });
    await ue.type(within(dialog).getByLabelText('Access token'), 'new-token');
    await ue.click(within(dialog).getByRole('button', { name: 'Reconnect' }));
    await waitFor(() =>
      expect(sent).toEqual([{ store_hash: 'abc123', access_token: 'new-token' }]),
    );
  });

  it("offers to reconnect the project's refused store beside another connected one", async () => {
    const other = { ...bigCommerceStore, id: RUN, label: 'Other Store', account_ref: 'zzz' };
    mswServer.use(
      http.get('/api/v1/integrations', () =>
        HttpResponse.json([other, { ...bigCommerceStore, grant_status: 'needs_reauth' }]),
      ),
      http.get(`${base}/catalog/store-sync`, () =>
        HttpResponse.json({
          connection_id: CONNECTION,
          store_hash: 'abc123',
          sync: null,
          last_import: null,
        }),
      ),
    );
    open();
    await userEvent.setup().click(screen.getByRole('tab', { name: 'BigCommerce' }));
    expect(await screen.findByText('Acme Store needs a new access token.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reconnect Acme Store' })).toBeEnabled();
    expect(screen.getByLabelText('Store')).toHaveTextContent('Other Store (zzz)');
  });

  it('drops the import error of one source when another is chosen', async () => {
    mswServer.use(
      http.post(`${base}/catalog/imports`, () =>
        HttpResponse.json(
          { error: { code: 'commerce_store_unavailable', message: 'The store could not be read' } },
          { status: 422 },
        ),
      ),
    );
    const ue = userEvent.setup();
    open();
    await ue.type(screen.getByLabelText('Store domain'), 'acme.example');
    await ue.click(screen.getByRole('button', { name: 'Review categories' }));
    expect(await screen.findByText('The store could not be read')).toBeInTheDocument();
    await ue.click(screen.getByRole('tab', { name: 'CSV' }));
    expect(screen.queryByText('The store could not be read')).toBeNull();
  });
});
