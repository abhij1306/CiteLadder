import { screen, waitFor, within } from '@testing-library/react';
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
import { mswServer } from '@/test/msw-server';
import { projectScope, renderWithProviders, type TestRole } from '@/test/render';
import { makeProject } from '@/test/fixtures/project';

const WS = '11111111-1111-4111-8111-111111111111';
const GRANT = '22222222-2222-4222-8222-222222222222';
const GSC = '33333333-3333-4333-8333-333333333333';
const GA4 = '44444444-4444-4444-8444-444444444444';
const PROJECT = '88888888-8888-4888-8888-888888888888';
const OTHER_PROJECT = '77777777-7777-4777-8777-777777777777';

const activeProject = makeProject({ id: PROJECT, workspace_id: WS, name: 'Example' });

vi.mock('@/lib/navigation/hard-navigate', () => ({ hardNavigate: vi.fn() }));

import { DataSourceSetup } from './data-source-setup';
import { SourceAction, SourceStateLabel } from './source-action';

function connection(
  id: string,
  provider: 'gsc' | 'ga4' | 'bing' | 'merchant_center',
  grantStatus = 'connected',
) {
  return {
    id,
    workspace_id: WS,
    grant_id: GRANT,
    provider,
    label: '',
    account_ref: '',
    grant_status: grantStatus,
    granted_scopes: [],
    last_synced_at: null,
    created_at: '2026-07-20T00:00:00Z',
    updated_at: '2026-07-20T00:00:00Z',
  };
}

function mapping(connectionId: string, projectId: string) {
  return {
    id: '99999999-9999-4999-8999-999999999999',
    workspace_id: WS,
    connection_id: connectionId,
    provider: 'gsc',
    property_ref: 'sc-domain:example.com',
    project_id: projectId,
    status: 'active',
    created_at: '2026-07-20T00:00:00Z',
    updated_at: '2026-07-20T00:00:00Z',
  };
}

function serve(connections: unknown[], mappings: Record<string, unknown[]> = {}) {
  mswServer.use(
    http.get('/api/v1/integrations', () => HttpResponse.json(connections)),
    http.get('/api/v1/integrations/:id/mappings', ({ params }) =>
      HttpResponse.json(mappings[String(params.id)] ?? []),
    ),
  );
}

function renderSetup({
  path = `/performance?project=${PROJECT}`,
  whenReady,
  role = 'owner',
}: { path?: string; whenReady?: string; role?: TestRole } = {}) {
  return renderWithProviders(
    <DataSourceSetup
      required={['gsc']}
      optional={['ga4']}
      title="Connect Search Console"
      whenReady={whenReady}
    />,
    { initialEntries: [path], projectSelection: projectScope(activeProject, role) },
  );
}

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
beforeEach(() => vi.mocked(hardNavigate).mockClear());
afterEach(() => mswServer.resetHandlers());
afterAll(() => mswServer.close());

describe('DataSourceSetup', () => {
  it('names a connected source without a property the same way on every page', async () => {
    serve([connection(GSC, 'gsc')]);
    const setup = renderSetup({ role: 'viewer' });
    expect(await screen.findByText('No property selected')).toBeVisible();
    setup.unmount();

    renderWithProviders(<SourceStateLabel provider="gsc" />, {
      projectSelection: projectScope(activeProject, 'viewer'),
    });
    expect(await screen.findByText('No property selected')).toBeVisible();
  });

  it.each([
    ['ready but not measured yet', 200, 'Not measured'],
    ['unreadable', 500, 'Unavailable'],
  ])('fills both cells of a source that is %s', async (_, status, word) => {
    serve([connection(GSC, 'gsc')], { [GSC]: [mapping(GSC, PROJECT)] });
    if (status === 500)
      mswServer.use(http.get('/api/v1/integrations', () => HttpResponse.json({}, { status })));
    renderWithProviders(
      <>
        <SourceStateLabel provider="gsc" />
        <SourceAction provider="gsc" />
      </>,
      { projectSelection: projectScope(activeProject, 'viewer') },
    );
    await waitFor(() => expect(screen.queryAllByText(word)).toHaveLength(2));
  });

  it('starts one Google consent for both sources and returns to this screen', async () => {
    const ue = userEvent.setup();
    serve([]);
    renderSetup({ path: '/performance?project=' + PROJECT + '&range=28d' });

    const connect = await screen.findByRole('button', { name: 'Connect Google' });
    expect(screen.getAllByRole('button', { name: /^Connect/ })).toHaveLength(1);
    await ue.click(connect);
    const target = new URL(vi.mocked(hardNavigate).mock.calls[0]![0], 'https://app.test');
    expect(target.pathname).toBe(`/api/v1/integrations/workspaces/${WS}/oauth/gsc/start`);
    const back = new URL(target.searchParams.get('return_to')!, 'https://app.test');
    expect(back.pathname).toBe('/performance');
    expect(back.searchParams.get('project')).toBe(PROJECT);
    expect(back.searchParams.get('range')).toBe('28d');
  });

  it('asks for Merchant Center consent on its own even when Google is already connected', async () => {
    const ue = userEvent.setup();
    serve([connection('55555555-5555-4555-8555-555555555555', 'gsc')]);
    renderWithProviders(
      <DataSourceSetup required={['merchant_center']} title="Connect Merchant Center" />,
      {
        initialEntries: [`/products/abc?project=${PROJECT}`],
        projectSelection: projectScope(activeProject, 'owner'),
      },
    );

    await ue.click(await screen.findByRole('button', { name: 'Connect Merchant Center' }));
    const target = new URL(vi.mocked(hardNavigate).mock.calls[0]![0], 'https://app.test');
    expect(target.pathname).toBe(
      `/api/v1/integrations/workspaces/${WS}/oauth/merchant_center/start`,
    );
    expect(new URL(target.searchParams.get('return_to')!, 'https://app.test').pathname).toBe(
      '/products/abc',
    );
  });

  it("shows the page's empty state until any source connects, then the rows", async () => {
    const ue = userEvent.setup();
    const page = (
      <DataSourceSetup
        required={['gsc']}
        optional={['ga4', 'bing']}
        title="Connect Search Console"
        unconnected={{ heading: 'Connect Google and Bing' }}
      />
    );
    serve([]);
    const first = renderWithProviders(page, {
      initialEntries: [`/performance?project=${PROJECT}`],
      projectSelection: projectScope(activeProject),
    });

    expect(await screen.findByRole('heading', { name: 'Connect Google and Bing' })).toBeVisible();
    expect(screen.queryByTestId('data-source-setup')).toBeNull();
    await ue.click(screen.getByRole('button', { name: 'Connect Bing' }));
    expect(new URL(vi.mocked(hardNavigate).mock.calls[0]![0], 'https://app.test').pathname).toBe(
      `/api/v1/integrations/workspaces/${WS}/oauth/bing/start`,
    );
    first.unmount();

    serve([connection(GA4, 'bing')]);
    renderWithProviders(page, {
      initialEntries: [`/performance?project=${PROJECT}`],
      projectSelection: projectScope(activeProject),
    });
    expect(await screen.findByTestId('data-source-setup')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Connect Google and Bing' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Connect Google' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect Bing' })).toBeNull();
  });

  it('after consent, opens the property picker once, for the first source, in place', async () => {
    const ue = userEvent.setup();
    let mapped: unknown = null;
    const mappings: Record<string, unknown[]> = {};
    serve([connection(GSC, 'gsc'), connection(GA4, 'ga4')], mappings);
    mswServer.use(
      http.post(`/api/v1/integrations/${GSC}/properties`, () =>
        HttpResponse.json([
          { property_ref: 'https://other.test/', label: 'Other', matches_project: false },
          { property_ref: 'sc-domain:example.com', label: 'example.com', matches_project: true },
        ]),
      ),
      http.post(`/api/v1/integrations/${GSC}/mappings`, async ({ request }) => {
        mapped = await request.json();
        mappings[GSC] = [mapping(GSC, PROJECT)];
        return HttpResponse.json(mapping(GSC, PROJECT), { status: 201 });
      }),
      http.post(`/api/v1/integrations/${GSC}/run`, () => new HttpResponse(null, { status: 200 })),
      http.post(`/api/v1/integrations/${GA4}/properties`, () =>
        HttpResponse.json([{ property_ref: '123', label: 'Main GA4', matches_project: null }]),
      ),
    );
    renderWithProviders(<DataSourceSetup required={['gsc', 'ga4']} title="Connect Google" />, {
      initialEntries: [`/performance?project=${PROJECT}&connected=gsc`],
      projectSelection: projectScope(activeProject),
    });

    expect(await screen.findByText('Google connected.')).toBeInTheDocument();
    const picker = await screen.findByRole('dialog', { name: 'Choose a Search Console property' });
    await ue.click(await within(picker).findByRole('radio', { name: /example\.com/ }));
    await waitFor(() =>
      expect(mapped).toEqual({
        provider: 'gsc',
        property_ref: 'sc-domain:example.com',
        project_id: PROJECT,
      }),
    );
    expect(await screen.findByText('sc-domain:example.com')).toBeVisible();
    expect(screen.queryAllByRole('dialog')).toEqual([]);
    expect(
      screen.getByRole('button', { name: 'Choose property for Google Analytics' }),
    ).toHaveTextContent('Choose property');
  });

  it("treats another project's property as unchosen and a refused grant as reconnect", async () => {
    serve([connection(GSC, 'gsc'), connection(GA4, 'ga4', 'needs_reauth')], {
      [GSC]: [mapping(GSC, OTHER_PROJECT)],
    });
    renderSetup();

    expect(
      await screen.findByRole('button', { name: 'Choose property for Search Console' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Choose the Search Console property' }),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Reconnect Google' })).toHaveTextContent('Reconnect');
  });

  it('names a failed mapping read instead of guessing a step from it', async () => {
    mswServer.use(
      http.get('/api/v1/integrations', () => HttpResponse.json([connection(GSC, 'gsc')])),
      http.get('/api/v1/integrations/:id/mappings', () =>
        HttpResponse.json({ error: { message: 'down' } }, { status: 403 }),
      ),
    );
    renderSetup();

    expect(await screen.findByText("Couldn't load your data sources")).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Choose property for Search Console' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Connect Search Console' })).toBeNull();
  });

  it('says the sources are from an earlier read when their refresh fails', async () => {
    serve([connection(GSC, 'gsc')], { [GSC]: [mapping(GSC, OTHER_PROJECT)] });
    const { queryClient } = renderSetup();
    const choose = { name: 'Choose property for Search Console' };
    expect(await screen.findByRole('button', choose)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();

    queryClient.setDefaultOptions({ queries: { retry: false } });
    mswServer.use(
      http.get('/api/v1/integrations/:id/mappings', () =>
        HttpResponse.json({ error: { message: 'down' } }, { status: 503 }),
      ),
    );
    await queryClient.refetchQueries();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't refresh your data sources",
    );
    expect(screen.getByRole('button', choose)).toBeVisible();

    serve([connection(GSC, 'gsc')], { [GSC]: [mapping(GSC, OTHER_PROJECT)] });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('asks a member to involve an admin instead of offering consent', async () => {
    serve([]);
    renderSetup({ role: 'member' });

    const setup = await screen.findByTestId('data-source-setup');
    expect(await within(setup).findByText('Ask a workspace owner or admin.')).toBeInTheDocument();
    expect(within(setup).queryByRole('button', { name: 'Connect Google' })).toBeNull();
  });

  it('claims no missing source while the reads load', async () => {
    let answer: (connections: unknown[]) => void = () => undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      answer = resolve;
    });
    mswServer.use(http.get('/api/v1/integrations', async () => HttpResponse.json(await pending)));
    renderSetup();

    expect(screen.queryByRole('heading', { name: 'Connect Search Console' })).toBeNull();
    answer([]);
    expect(
      await screen.findByRole('heading', { name: 'Connect Search Console' }),
    ).toBeInTheDocument();
  });

  it('shows the ready content in place of the setup card once sources are ready', async () => {
    serve([connection(GSC, 'gsc')], { [GSC]: [mapping(GSC, PROJECT)] });
    mswServer.use(
      http.get(`/api/v1/integrations/${GSC}/syncs/progress`, () =>
        HttpResponse.json({
          connection_id: GSC,
          state: 'complete',
          total_windows: 1,
          completed_windows: 1,
          failed_windows: 0,
          covered_from: '2026-01-01',
          covered_through: '2026-07-20',
        }),
      ),
    );
    renderSetup({ whenReady: 'Waiting for the first import.' });
    expect(await screen.findByText('Waiting for the first import.')).toBeInTheDocument();
    expect(screen.queryByTestId('data-source-setup')).toBeNull();
  });
});
