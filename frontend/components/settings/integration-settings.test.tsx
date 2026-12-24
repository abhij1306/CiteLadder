import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';

import { hardNavigate } from '@/lib/navigation/hard-navigate';
import { queryKeys } from '@/lib/api/query-keys';
import { mswServer } from '@/test/msw-server';
import { LocationProbe, projectScope, renderWithProviders, type TestRole } from '@/test/render';
import { makeProject } from '@/test/fixtures/project';
import { DISPLAY_TIME_ZONE_COOKIE } from '@/lib/display-timezone';

let search = '';
vi.mock('@/lib/navigation/hard-navigate', () => ({ hardNavigate: vi.fn() }));
const assignMock = vi.mocked(hardNavigate);

const WS = '11111111-1111-4111-8111-111111111111';
const GRANT_GOOGLE = '22222222-2222-4222-8222-222222222222';
const GRANT_MS = '55555555-5555-4555-8555-555555555555';
const CONN_GSC = '33333333-3333-4333-8333-333333333333';
const CONN_GA4 = '44444444-4444-4444-8444-444444444444';
const CONN_BING = '66666666-6666-4666-8666-666666666666';
const SYNC = '77777777-7777-4777-8777-777777777777';
const LATER_SYNC = '12121212-1212-4212-8212-121212121212';
const MAPPING_ID = '99999999-9999-4999-8999-999999999999';

const activeProject = makeProject({
  id: '88888888-8888-4888-8888-888888888888',
  workspace_id: WS,
  name: 'Example.com',
  brand_name: 'Example',
});

function renderSettings(role: TestRole = 'owner') {
  return renderWithProviders(
    <>
      <IntegrationSettings />
      <LocationProbe />
    </>,
    {
      initialEntries: [`/settings${search ? `?${search}` : ''}`],
      projectSelection: projectScope(activeProject, role),
    },
  );
}

import { IntegrationSettings } from './integration-settings';

// Fixture shapes from the contract suite (lib/api/integrations.test.ts):
// a connection joined to grant status + granted scopes, never a token field.
function connection(overrides: Record<string, unknown> = {}) {
  return {
    id: CONN_GSC,
    workspace_id: WS,
    grant_id: GRANT_GOOGLE,
    provider: 'gsc',
    label: 'example.com GSC',
    account_ref: 'sc-domain:example.com',
    grant_status: 'connected',
    granted_scopes: ['https://www.googleapis.com/auth/webmasters.readonly'],
    last_synced_at: '2026-07-23T04:12:00Z',
    created_at: '2026-07-20T00:00:00Z',
    updated_at: '2026-07-23T04:12:00Z',
    ...overrides,
  };
}

const gscConnection = connection();
const ga4Connection = connection({
  id: CONN_GA4,
  provider: 'ga4',
  label: 'example.com GA4',
  account_ref: 'properties/123456789',
  granted_scopes: ['https://www.googleapis.com/auth/analytics.readonly'],
  last_synced_at: '2026-07-23T04:09:00Z',
});
const bingConnection = connection({
  id: CONN_BING,
  grant_id: GRANT_MS,
  provider: 'bing',
  label: 'example.com Bing',
  account_ref: 'https://example.com/',
  grant_status: 'needs_reauth',
  granted_scopes: ['bing.webmaster.readonly'],
  last_synced_at: '2026-07-21T22:41:00Z',
});

function syncRun(overrides: Record<string, unknown> = {}) {
  return {
    id: SYNC,
    connection_id: CONN_GSC,
    sync_kind: 'on_demand',
    status: 'queued',
    window_start: '2026-07-16',
    window_end: '2026-07-22',
    row_count: 0,
    processing: false,
    resync_seq: 1,
    error_code: '',
    error_detail: '',
    created_at: '2026-07-23T04:31:00Z',
    updated_at: '2026-07-23T04:31:00Z',
    completed_at: null,
    ...overrides,
  };
}

function mockList(items: Record<string, unknown>[]) {
  mswServer.use(http.get('/api/v1/integrations', () => HttpResponse.json(items)));
}

function mockMappings() {
  mswServer.use(
    http.get('/api/v1/integrations/:connectionId/mappings', ({ params }) => {
      const connectionId = String(params.connectionId);
      const source = [gscConnection, ga4Connection, bingConnection].find(
        (conn) => conn.id === connectionId,
      );
      return HttpResponse.json([
        {
          id: MAPPING_ID,
          workspace_id: WS,
          connection_id: connectionId,
          provider: source?.provider ?? 'gsc',
          property_ref: source?.account_ref ?? '',
          project_id: activeProject.id,
          status: 'active',
          created_at: '2026-07-20T00:00:00Z',
          updated_at: '2026-07-20T00:00:00Z',
        },
      ]);
    }),
  );
}

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
beforeEach(() => mockMappings());
afterEach(() => {
  mswServer.resetHandlers();
  document.cookie = `${DISPLAY_TIME_ZONE_COOKIE}=; Path=/; Max-Age=0`;
});
afterAll(() => mswServer.close());

describe('IntegrationSettings — empty state + OAuth navigation', () => {
  beforeEach(() => {
    search = '';
    assignMock.mockClear();
  });

  it('lists every provider as available with nothing connected, and Connect hard-navigates to the OAuth start', async () => {
    const ue = userEvent.setup();
    mockList([]);
    renderSettings();

    expect(await screen.findByTestId('available-row-google')).toHaveTextContent('Google');
    expect(screen.queryByRole('region', { name: /^Connected/ })).toBeNull();

    await ue.click(screen.getByRole('button', { name: 'Connect Google' }));
    expect(assignMock).toHaveBeenCalledWith(
      `/api/v1/integrations/workspaces/${WS}/oauth/gsc/start`,
    );

    await ue.click(screen.getByRole('button', { name: 'Connect Bing' }));
    expect(assignMock).toHaveBeenCalledWith(
      `/api/v1/integrations/workspaces/${WS}/oauth/bing/start`,
    );
  });
});

describe('IntegrationSettings — connected rows', () => {
  beforeEach(() => {
    search = '';
    assignMock.mockClear();
  });

  it('Reconnect hard-navigates to the family OAuth start endpoint, shown on the row only when sign-in is lost', async () => {
    const ue = userEvent.setup();
    mockList([gscConnection, ga4Connection, bingConnection]);
    renderSettings();

    const gscRow = await screen.findByTestId('connection-row-gsc');
    expect(within(gscRow).queryByRole('button', { name: /^Reconnect/ })).toBeNull();
    await ue.click(within(gscRow).getByRole('button', { name: 'Google Search Console actions' }));
    await ue.click(await screen.findByRole('menuitem', { name: 'Reconnect' }));
    expect(assignMock).toHaveBeenCalledWith(
      `/api/v1/integrations/workspaces/${WS}/oauth/gsc/start`,
    );

    const bingRow = screen.getByTestId('connection-row-bing');
    expect(bingRow).toHaveTextContent('Reconnect needed');
    await ue.click(within(bingRow).getByRole('button', { name: 'Reconnect Bing' }));
    expect(assignMock).toHaveBeenCalledWith(
      `/api/v1/integrations/workspaces/${WS}/oauth/bing/start`,
    );
  });

  it('Test runs the probe and shows the inline result', async () => {
    const ue = userEvent.setup();
    mockList([gscConnection, ga4Connection]);
    mswServer.use(
      http.post(`/api/v1/integrations/${CONN_GSC}/test`, () =>
        HttpResponse.json({
          connection_id: CONN_GSC,
          status: 'ok',
          error_code: '',
          detail: '',
          tested_at: '2026-07-23T05:00:00Z',
        }),
      ),
    );
    renderSettings();

    const row = await screen.findByTestId('connection-row-gsc');
    await ue.click(within(row).getByRole('button', { name: 'Google Search Console actions' }));
    await ue.click(await screen.findByRole('menuitem', { name: 'Test' }));
    expect(await within(row).findByText('Connection succeeded.')).toBeInTheDocument();
  });

  it('lets a Member sync without offering the credential controls the Member lacks', async () => {
    const ue = userEvent.setup();
    mockList([gscConnection, ga4Connection]);
    renderSettings('member');

    const row = await screen.findByTestId('connection-row-gsc');
    expect(await within(row).findByText('Connected')).toBeInTheDocument();
    await ue.click(within(row).getByRole('button', { name: 'Google Search Console actions' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByText('sc-domain:example.com')).toBeInTheDocument();
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Sync now']);
    expect(within(menu).getByRole('menuitem', { name: 'Sync now' })).not.toHaveAttribute(
      'data-disabled',
    );
    expect(within(row).queryByRole('button', { name: /^Choose/ })).toBeNull();
    const bing = screen.getByTestId('available-row-microsoft');
    expect(screen.getAllByText('Ask a workspace owner or admin.')).toHaveLength(1);
    expect(within(bing).queryByRole('button', { name: 'Connect Bing' })).toBeNull();
  });

  it('offers Choose property on the row while no property is selected', async () => {
    const ue = userEvent.setup();
    mockList([gscConnection, ga4Connection]);
    mswServer.use(
      http.get('/api/v1/integrations/:connectionId/mappings', () => HttpResponse.json([])),
      http.post(`/api/v1/integrations/${CONN_GSC}/properties`, () => HttpResponse.json([])),
    );
    renderSettings();

    const row = await screen.findByTestId('connection-row-gsc');
    expect(await within(row).findByText('No property selected')).toBeInTheDocument();
    await ue.click(within(row).getByRole('button', { name: 'Choose property for Search Console' }));
    expect(
      await screen.findByRole('dialog', { name: 'Choose a Search Console property' }),
    ).toBeInTheDocument();
  });
});

describe('IntegrationSettings — crawl-log sources', () => {
  const crawlSource = (overrides: Record<string, unknown>) => ({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    kind: 'webhook',
    setup: 'cloudflare_logpush',
    preset: 'cloudflare_logpush',
    buffer_interval_seconds: null,
    format: 'ndjson',
    collection_point: 'cdn_edge',
    sampling: { kind: 'none' },
    origin: 'https://www.example.com',
    host: 'www.example.com',
    status: 'active',
    state: 'active',
    stall_reason: null,
    stalled_at: null,
    token_prefix: 'clw_abcdefgh',
    token_holder_left: false,
    connection: 'connected',
    last_accepted_batch: '2026-07-22T00:00:00Z',
    last_processed_at: '2026-07-22T00:05:00Z',
    rejected_lines: 3,
    overlapping_lines: 0,
    unsupported_uploads: 0,
    unsupported_batches: 0,
    pull: null,
    ...overrides,
  });

  it('lists live sources as Connected rows, drops revoked ones, and still offers another host', async () => {
    mockList([]);
    mswServer.use(
      http.get(`/api/v1/projects/${activeProject.id}/crawl-logs/sources`, () =>
        HttpResponse.json({
          availability: 'available',
          gcp_pull: {
            availability: 'available',
            reader_email: null,
            log_filter: '',
            catalog_version: '2',
          },
          items: [
            crawlSource({ token_holder_left: true }),
            crawlSource({
              id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              host: 'shop.example.com',
              token_holder_left: undefined,
            }),
            crawlSource({
              id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              host: 'old.example.com',
              status: 'revoked',
              state: 'revoked',
              connection: 'not_connected',
            }),
          ],
        }),
      ),
    );
    renderSettings();

    const connected = await screen.findByRole('region', { name: 'Connected' });
    const rows = within(connected).getAllByTestId(/^crawl-source-row-/);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(
      'www.example.comCloudflare LogpushRotate token: the person who created it lost accessConnected',
    );
    expect(rows[1]).toHaveTextContent(
      'shop.example.comCloudflare LogpushUnknown whether the person who created the token still has accessConnected',
    );
    expect(within(connected).queryByText('old.example.com')).toBeNull();
    expect(screen.getByTestId('available-row-crawl-logs')).toHaveTextContent('Crawl logs');
    expect(screen.getByRole('button', { name: 'Connect crawl logs' })).toBeEnabled();
  });
});

describe('IntegrationSettings — BigCommerce', () => {
  beforeEach(() => {
    search = '';
  });

  it('connects a store with its hash and token, then lists it with the connected rows', async () => {
    const ue = userEvent.setup();
    const listed: Record<string, unknown>[] = [gscConnection];
    const sent: unknown[] = [];
    const store = connection({
      id: CONN_BING,
      grant_id: GRANT_MS,
      provider: 'bigcommerce',
      label: 'Acme Store',
      account_ref: 'abc123',
      granted_scopes: [],
      last_synced_at: null,
    });
    mswServer.use(
      http.get('/api/v1/integrations', () => HttpResponse.json(listed)),
      http.post('/api/v1/integrations/bigcommerce', async ({ request }) => {
        sent.push(await request.json());
        listed.push(store);
        return HttpResponse.json(store, { status: 201 });
      }),
    );
    renderSettings();

    const card = await screen.findByTestId('available-row-bigcommerce');
    await ue.click(within(card).getByRole('button', { name: 'Connect BigCommerce' }));
    const dialog = await screen.findByRole('dialog', { name: 'Connect a BigCommerce store' });
    await ue.type(within(dialog).getByLabelText('Store hash'), ' abc123 ');
    await ue.type(within(dialog).getByLabelText('Access token'), 'secret-token');
    await ue.click(within(dialog).getByRole('button', { name: 'Connect' }));

    await waitFor(() =>
      expect(sent).toEqual([{ store_hash: 'abc123', access_token: 'secret-token' }]),
    );
    const connected = await screen.findByRole('region', { name: 'Connected' });
    const row = await within(connected).findByTestId('connection-row-bigcommerce');
    expect(row).toHaveTextContent('Acme Storeabc123ConnectedNever');
    expect(row).not.toHaveTextContent('secret-token');
    expect(screen.getByRole('heading', { name: 'Connected (2)' })).toBeInTheDocument();
  });

  it('clears a refused test once the store is reconnected', async () => {
    const ue = userEvent.setup();
    const store = connection({
      id: CONN_BING,
      grant_id: GRANT_MS,
      provider: 'bigcommerce',
      label: 'Acme Store',
      account_ref: 'abc123',
      granted_scopes: [],
    });
    mswServer.use(
      http.get('/api/v1/integrations', () => HttpResponse.json([store])),
      http.post(`/api/v1/integrations/${CONN_BING}/test`, () => {
        return HttpResponse.json({
          connection_id: CONN_BING,
          status: 'failed',
          error_code: 'grant_auth_failed',
          detail: 'BigCommerce refused the API token',
          tested_at: '2026-12-01T00:00:00Z',
        });
      }),
      http.post('/api/v1/integrations/bigcommerce', () =>
        HttpResponse.json(store, { status: 201 }),
      ),
    );
    renderSettings();
    await ue.click(await screen.findByRole('button', { name: 'Acme Store actions' }));
    await ue.click(screen.getByRole('menuitem', { name: 'Test' }));
    await ue.click(await screen.findByRole('button', { name: 'Reconnect Acme Store' }));
    const dialog = await screen.findByRole('dialog', { name: 'Reconnect Acme Store' });
    await ue.type(within(dialog).getByLabelText('Access token'), 'new-token');
    await ue.click(within(dialog).getByRole('button', { name: 'Reconnect' }));
    const row = await screen.findByTestId('connection-row-bigcommerce');
    await waitFor(() => expect(row).toHaveTextContent('Acme Storeabc123Connected'));
    expect(row).not.toHaveTextContent('BigCommerce refused the API token');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Acme Store actions' })).toHaveFocus(),
    );
  });

  it('keeps the keyboard in the row when a store that lost its access is reconnected', async () => {
    const ue = userEvent.setup();
    const store = (grant_status: string) =>
      connection({
        id: CONN_BING,
        grant_id: GRANT_MS,
        provider: 'bigcommerce',
        label: 'Acme Store',
        account_ref: 'abc123',
        granted_scopes: [],
        grant_status,
      });
    let listed = store('needs_reauth');
    mswServer.use(
      http.get('/api/v1/integrations', () => HttpResponse.json([listed])),
      http.post('/api/v1/integrations/bigcommerce', () => {
        listed = store('connected');
        return HttpResponse.json(listed, { status: 201 });
      }),
    );
    renderSettings();
    await ue.click(await screen.findByRole('button', { name: 'Reconnect Acme Store' }));
    const dialog = await screen.findByRole('dialog', { name: 'Reconnect Acme Store' });
    await ue.type(within(dialog).getByLabelText('Access token'), 'new-token');
    await ue.click(within(dialog).getByRole('button', { name: 'Reconnect' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Acme Store actions' })).toHaveFocus(),
    );
    expect(screen.queryByRole('button', { name: 'Reconnect Acme Store' })).toBeNull();
  });

  it('tells a Member to ask an admin instead of offering the token form', async () => {
    mockList([]);
    renderSettings('member');

    const card = await screen.findByTestId('available-row-bigcommerce');
    expect(screen.getAllByText('Ask a workspace owner or admin.')).toHaveLength(1);
    expect(within(card).queryByRole('button', { name: 'Connect BigCommerce' })).toBeNull();
  });

  it('drops a disconnected store from Connected but keeps one being disconnected', async () => {
    const store = (id: string, grant_status: 'revoked' | 'pending_revocation') =>
      connection({
        id,
        grant_id: id,
        provider: 'bigcommerce',
        label: grant_status,
        account_ref: id,
        granted_scopes: [],
        grant_status,
      });
    mockList([
      store('00000000-0000-4000-8000-0000000000a1', 'revoked'),
      store('00000000-0000-4000-8000-0000000000a2', 'pending_revocation'),
    ]);
    renderSettings();

    const connected = await screen.findByRole('region', { name: 'Connected' });
    expect(
      within(connected)
        .getAllByTestId('connection-row-bigcommerce')
        .map((row) => row.textContent),
    ).toEqual([expect.stringContaining('pending_revocation')]);
    expect(screen.getByRole('heading', { name: 'Connected (1)' })).toBeInTheDocument();
  });
});

describe('IntegrationSettings — disconnect and remove', () => {
  beforeEach(() => {
    search = '';
    assignMock.mockClear();
  });

  it('disconnects the whole grant after confirmation, keeping imported data', async () => {
    const ue = userEvent.setup();
    let deleted = '';
    mockList([gscConnection, ga4Connection]);
    mswServer.use(
      http.delete('/api/v1/integrations/:id', ({ params }) => {
        deleted = String(params.id);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    renderSettings();

    const row = await screen.findByTestId('connection-row-ga4');
    const openDisconnect = async () => {
      await ue.click(within(row).getByRole('button', { name: 'Google Analytics 4 actions' }));
      await ue.click(await screen.findByRole('menuitem', { name: 'Disconnect Google' }));
    };
    await openDisconnect();
    const dialog = await screen.findByRole('alertdialog', { name: 'Disconnect Google?' });
    await ue.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(deleted).toBe('');

    await openDisconnect();
    await ue.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Disconnect' }),
    );
    await waitFor(() => expect(deleted).toBe(CONN_GSC));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it("folds every action into the row's menu, destructive last, Remove removing only this project's property", async () => {
    const ue = userEvent.setup();
    let removed = '';
    mockList([gscConnection, ga4Connection]);
    mswServer.use(
      http.delete('/api/v1/integrations/mappings/:id', ({ params }) => {
        removed = String(params.id);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    renderSettings();

    const row = await screen.findByTestId('connection-row-gsc');
    expect(await within(row).findByText('Connected')).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /^(Choose|Sync|Test|Remove)\b/ })).toBeNull();
    await ue.click(within(row).getByRole('button', { name: 'Google Search Console actions' }));
    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Choose property', 'Sync now', 'Test', 'Reconnect', 'Remove', 'Disconnect Google']);
    await ue.click(within(menu).getByRole('menuitem', { name: 'Remove' }));
    await waitFor(() => expect(removed).toBe(MAPPING_ID));
  });
});

function mockMerchantCenter(mapping: () => Record<string, unknown>) {
  const id = CONN_GA4;
  mockList([connection({ id, provider: 'merchant_center', account_ref: '424242' })]);
  mswServer.use(
    http.get(`/api/v1/integrations/${id}/mappings`, () =>
      HttpResponse.json([
        {
          id: MAPPING_ID,
          workspace_id: WS,
          connection_id: id,
          provider: 'merchant_center',
          property_ref: '424242',
          project_id: activeProject.id,
          status: 'active',
          created_at: '2026-07-20T00:00:00Z',
          updated_at: '2026-07-20T00:00:00Z',
          ...mapping(),
        },
      ]),
    ),
  );
  return id;
}

describe('IntegrationSettings — partial catalog', () => {
  it.each([
    [
      { partial_catalog: { products_read: 9500 } },
      'Partial: 9,500 products read, catalog limit reached',
    ],
    [
      { catalog_full: { products_not_added: 1200 } },
      'Partial: 1,200 products not added, the catalog is full',
    ],
    [
      { partial_catalog: { products_read: 9500 }, catalog_full: { products_not_added: 1 } },
      'Partial: 9,500 products read, catalog limit reached; 1 product not added, the catalog is full',
    ],
    [{ partial_catalog: null, catalog_full: null }, null],
  ])('says what of the Merchant Center catalog is missing: %j', async (mapping, note) => {
    mockMerchantCenter(() => mapping);
    renderSettings();
    const row = within(await screen.findByTestId('connection-row-merchant_center'));
    expect(await row.findByText('424242')).toBeInTheDocument();
    expect(row.queryByText(/^Partial/)?.textContent ?? null).toBe(note);
  });
});

describe('IntegrationSettings — a sync this page did not start', () => {
  function serveRun(first: string) {
    const run = { status: first, error_detail: '' };
    const reads = { mappings: 0 };
    const id = mockMerchantCenter(() => {
      reads.mappings += 1;
      return { latest_sync: { id: SYNC, status: run.status } };
    });
    mswServer.use(
      http.get(`/api/v1/integrations/${id}/syncs/${SYNC}`, () =>
        HttpResponse.json(syncRun({ ...run, connection_id: id, row_count: 12 })),
      ),
    );
    const { queryClient } = renderSettings();
    const move = async (status: string, error_detail = '') => {
      Object.assign(run, { status, error_detail });
      await queryClient.invalidateQueries({ queryKey: queryKeys.integrations.sync(WS, id, SYNC) });
    };
    return { move, reads };
  }
  const merchantRow = async () =>
    within(await screen.findByTestId('connection-row-merchant_center'));

  it.each([
    ['succeeded', '', /12 rows imported/],
    ['failed', 'The account could not be read', /The account could not be read/],
  ])('follows it from queued until it %s, then refreshes', async (end, detail, text) => {
    const { move, reads } = serveRun('queued');
    const row = await merchantRow();
    expect(await row.findByText('Queued')).toBeInTheDocument();
    await move('running');
    expect(await row.findByText('Running')).toBeInTheDocument();
    expect(reads.mappings).toBe(1);
    await move(end, detail);
    expect(await row.findByText(text)).toBeInTheDocument();
    await waitFor(() => expect(reads.mappings).toBe(2));
    expect(row.getByText(text)).toBeInTheDocument();
  });

  it('drops the sync it followed once a later one has ended', async () => {
    const run = { id: SYNC, status: 'running' };
    const id = mockMerchantCenter(() => ({ latest_sync: { ...run } }));
    mswServer.use(
      http.get(`/api/v1/integrations/${id}/syncs/:run`, () =>
        HttpResponse.json(syncRun({ ...run, connection_id: id, row_count: 12 })),
      ),
    );
    const { queryClient } = renderSettings();
    const row = await merchantRow();
    expect(await row.findByText('Running')).toBeInTheDocument();
    run.status = 'succeeded';
    await queryClient.invalidateQueries({ queryKey: queryKeys.integrations.all });
    expect(await row.findByText(/12 rows imported/)).toBeInTheDocument();
    run.id = LATER_SYNC;
    await queryClient.invalidateQueries({ queryKey: queryKeys.integrations.mappings(WS, id) });
    expect(await row.findByText('Connected')).toBeInTheDocument();
  });

  it('shows the failure of the last sync, but not its success, when the page opens later', async () => {
    serveRun('failed');
    expect(await (await merchantRow()).findByText('Failed')).toBeInTheDocument();
    cleanup();
    serveRun('succeeded');
    const row = await merchantRow();
    expect(await row.findByText('424242')).toBeInTheDocument();
    expect(row.getByText('Connected')).toBeInTheDocument();
  });
});

describe('IntegrationSettings — sync polling', () => {
  beforeEach(() => {
    search = '';
    assignMock.mockClear();
  });

  it('Sync now enqueues, polls the run until its reports are built, then refreshes the connections list', async () => {
    const ue = userEvent.setup();
    let runStatus = 'running';
    let processing = false;
    let listCalls = 0;
    let syncBody: unknown = null;
    mswServer.use(
      http.get('/api/v1/integrations', () => {
        listCalls += 1;
        return HttpResponse.json([gscConnection, ga4Connection]);
      }),
      http.post(`/api/v1/integrations/${CONN_GSC}/sync`, async ({ request }) => {
        syncBody = await request.json();
        return HttpResponse.json(
          { sync_run_id: SYNC, connection_id: CONN_GSC, status: 'queued' },
          { status: 202 },
        );
      }),
      http.get(`/api/v1/integrations/${CONN_GSC}/syncs/${SYNC}`, () =>
        HttpResponse.json(
          syncRun({
            status: runStatus,
            processing,
            row_count: 2148,
            completed_at: runStatus === 'succeeded' ? '2026-07-23T04:33:00Z' : null,
          }),
        ),
      ),
    );
    const { queryClient } = renderWithProviders(<IntegrationSettings />, {
      projectSelection: projectScope(activeProject),
    });

    const row = await screen.findByTestId('connection-row-gsc');
    const syncItem = async () => {
      await ue.click(within(row).getByRole('button', { name: 'Google Search Console actions' }));
      return screen.findByRole('menuitem', { name: 'Sync now' });
    };
    const syncDisabled = async () => {
      const disabled = (await syncItem()).hasAttribute('data-disabled');
      await ue.keyboard('{Escape}');
      return disabled;
    };
    await waitFor(() => expect(listCalls).toBe(1));
    expect(await within(row).findByText('Connected')).toBeInTheDocument();
    await ue.click(await syncItem());
    await waitFor(() => expect(syncBody).toEqual({ project_id: activeProject.id }));

    expect(await within(row).findByText('Running')).toBeInTheDocument();
    expect(within(row).getByText(/2,148 rows · window Jul 16–Jul 22/)).toBeInTheDocument();
    expect(await syncDisabled()).toBe(true);

    runStatus = 'succeeded';
    processing = true;
    await queryClient.invalidateQueries({
      queryKey: queryKeys.integrations.sync(WS, CONN_GSC, SYNC),
    });
    expect(await within(row).findByText('Processing')).toBeInTheDocument();
    expect(within(row).getByText('2,148 rows imported · updating reports')).toBeInTheDocument();
    expect(await syncDisabled()).toBe(true);

    processing = false;
    await queryClient.invalidateQueries({
      queryKey: queryKeys.integrations.sync(WS, CONN_GSC, SYNC),
    });
    expect(await within(row).findByText('Completed')).toBeInTheDocument();
    expect(within(row).getByText('2,148 rows imported · window Jul 16–Jul 22')).toBeInTheDocument();
    await waitFor(() => expect(listCalls).toBeGreaterThan(1));
    expect(await syncDisabled()).toBe(false);
  });
});

describe('IntegrationSettings — OAuth callback notice (C2)', () => {
  beforeEach(() => {
    assignMock.mockClear();
  });

  it('shows the success notice for ?connected= and strips the params from the URL', async () => {
    search = `tab=integrations&project=${activeProject.id}&connected=gsc`;
    mockList([gscConnection, ga4Connection]);
    renderSettings();

    const notice = await screen.findByRole('status');
    expect(notice).toHaveTextContent('Google connected.');
    expect(notice.textContent).toMatch(/Nothing imports until you choose a property/);
    expect(notice.textContent).not.toMatch(/OAuth|grant/);
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe(
        `/settings?tab=integrations&project=${activeProject.id}`,
      ),
    );
  });

  it('explains a failed callback in words, never the raw code', async () => {
    search = 'tab=integrations&error=oauth_exchange_failed';
    mockList([]);
    renderSettings();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Connection failed.');
    expect(alert).not.toHaveTextContent('oauth_exchange_failed');
    expect(await screen.findByTestId('available-row-google')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/settings?tab=integrations'),
    );
  });

  it('renders no notice and does not touch the URL without callback params', async () => {
    search = 'tab=integrations';
    mockList([gscConnection, ga4Connection]);
    renderSettings();

    await screen.findByTestId('connection-row-gsc');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('location').textContent).toBe('/settings?tab=integrations');
  });
});
