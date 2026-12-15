import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vite-plus/test';

import type { AgentConnector } from '@citeladder/contracts/agent-connectors';
import { agentConnectorsApi } from '@/lib/api/agent-connectors';
import { LocationProbe, renderWithProviders, selectionAs, type TestRole } from '@/test/render';

const { list, enable, disconnect, revokeAllow, navigate } = vi.hoisted(() => ({
  list: vi.fn<() => Promise<AgentConnector[]>>(),
  enable: vi.fn<(workspaceId: string, connectorId: string) => Promise<void>>(),
  disconnect: vi.fn<(workspaceId: string, connectorId: string) => Promise<void>>(),
  revokeAllow: vi.fn<(workspaceId: string, connectorId: string, tool: string) => Promise<void>>(),
  navigate: vi.fn<(url: string) => void>(),
}));
Object.assign(agentConnectorsApi, { list, enable, disconnect, revokeAllow });
vi.mock('@/lib/navigation/hard-navigate', () => ({ hardNavigate: navigate }));

import { AgentConnectors } from './agent-connectors';

const notion = (patch: Partial<AgentConnector>): AgentConnector => ({
  id: 'notion',
  name: 'Notion',
  enabled: false,
  connection: { status: 'not_connected' },
  ...patch,
});

function renderTab(role: TestRole) {
  return renderWithProviders(<AgentConnectors />, { projectSelection: selectionAs(role) });
}

beforeEach(() => {
  list.mockReset();
  enable.mockReset().mockResolvedValue(undefined);
  disconnect.mockReset().mockResolvedValue(undefined);
  revokeAllow.mockReset().mockResolvedValue(undefined);
  navigate.mockReset();
});

it('names the connector after sign-in and leaves only the tab in the URL', async () => {
  list.mockResolvedValue([notion({ enabled: true })]);
  renderWithProviders(
    <>
      <AgentConnectors />
      <LocationProbe />
    </>,
    {
      projectSelection: selectionAs('member'),
      initialEntries: ['/settings?tab=connectors&connector=notion&connected=notion'],
    },
  );
  expect(await screen.findByText('Notion connected.')).toBeVisible();
  await waitFor(() =>
    expect(screen.getByTestId('location').textContent).toBe('/settings?tab=connectors'),
  );
});

it('lets only an Owner or Admin turn a connector on for the workspace', async () => {
  const user = userEvent.setup();
  list.mockResolvedValue([notion({})]);
  const member = renderTab('member');
  const row = await screen.findByTestId('connector-row-notion');
  expect(row).toHaveTextContent('NotionAsk a workspace owner or admin.Off');
  expect(within(row).queryByRole('button')).toBeNull();
  member.unmount();

  renderTab('admin');
  await user.click(await screen.findByRole('button', { name: 'Turn on' }));
  expect(enable.mock.calls[0]?.[1]).toBe('notion');
});

it('connects a member through the sign-in route and disconnects only after confirmation, even once turned off', async () => {
  const user = userEvent.setup();
  list.mockResolvedValueOnce([notion({ enabled: true })]);
  const view = renderTab('member');
  await user.click(await screen.findByRole('button', { name: 'Connect' }));
  expect(navigate.mock.calls[0]?.[0]).toMatch(
    /\/agent\/connectors\/workspaces\/([^/]+)\/notion\/connect\?return_to=%2Fsettings%3Ftab%3Dconnectors%26workspace%3D\1$/u,
  );
  view.unmount();

  list.mockResolvedValue([
    notion({
      enabled: false,
      connection: {
        status: 'connected',
        connected_at: '2026-12-01T10:00:00Z',
        read_tools: 2,
        write_tools: 1,
        allowed_tools: [],
      },
    }),
  ]);
  renderTab('member');
  const row = await screen.findByTestId('connector-row-notion');
  expect(row).toHaveTextContent('Off');
  await user.click(within(row).getByRole('button', { name: 'Disconnect' }));
  expect(disconnect).not.toHaveBeenCalled();
  await user.click(
    within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Disconnect' }),
  );
  expect(disconnect.mock.calls[0]?.[1]).toBe('notion');
});

it('lists always-allowed tools only once one exists and revokes the one clicked', async () => {
  const user = userEvent.setup();
  const connection = {
    status: 'connected' as const,
    connected_at: '2026-12-01T10:00:00Z',
    read_tools: 2,
    write_tools: 2,
  };
  list.mockResolvedValueOnce([
    notion({ enabled: true, connection: { ...connection, allowed_tools: [] } }),
  ]);
  const view = renderTab('member');
  await screen.findByTestId('connector-row-notion');
  expect(screen.queryByRole('heading', { name: 'Always allowed' })).toBeNull();
  view.unmount();

  list.mockResolvedValue([
    notion({
      enabled: true,
      connection: {
        ...connection,
        allowed_tools: [
          { name: 'notion-create-pages', title: 'Create pages' },
          { name: 'notion-update-page', title: 'Update a page' },
        ],
      },
    }),
  ]);
  renderTab('member');
  const row = (await screen.findByText('Update a page')).closest('li');
  if (!row) throw new Error('The allowed tool has no row');
  await user.click(within(row).getByRole('button', { name: 'Revoke' }));
  expect(revokeAllow.mock.calls[0]?.slice(1)).toEqual(['notion', 'notion-update-page']);
});
