import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { BrowserRouter } from 'react-router-dom';

import { ApiError } from '@/lib/api/errors';
import { createAppQueryClient } from '@/lib/api/query-client';
import { ProjectSelectionProvider } from '@/lib/project/project-scope';
import { makeProject } from '@/test/fixtures/project';
import { projectScope, testProjectSelection, type TestRole } from '@/test/render';

const activeProject = makeProject({
  id: '00000000-0000-4000-8000-0000000000p1',
  workspace_id: '00000000-0000-4000-8000-0000000000w1',
  name: 'Acme Storage',
  brand_name: 'Acme',
});
const nextProject = {
  ...activeProject,
  id: '00000000-0000-4000-8000-0000000000p2',
  name: 'Beta Storage',
};
const setActiveProjectId = vi.fn();

const deleteProject = vi.fn().mockResolvedValue(undefined);
const listProjects = vi.fn().mockResolvedValue([]);
vi.mock('@/lib/api/projects', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/projects')>();
  Object.assign(actual.projectsApi, {
    deleteProject: (id: string) => deleteProject(id),
    listProjects: () => listProjects(),
  });
  return actual;
});

vi.mock('@/components/settings/provider-settings', () => ({
  ProviderSettings: () => <div data-testid="provider-settings-panel">provider settings</div>,
}));

vi.mock('@/components/settings/integration-settings', () => ({
  IntegrationSettings: () => <div data-testid="integration-settings-panel">integrations</div>,
}));

import { SettingsScreen } from './settings-screen';

function renderScreen({ role = 'owner' }: { role?: TestRole } = {}) {
  const queryClient = createAppQueryClient();
  const selection = testProjectSelection({
    ...projectScope(activeProject, role),
    setActiveProjectId,
  });
  return render(
    <BrowserRouter>
      <QueryClientProvider client={queryClient}>
        <ProjectSelectionProvider value={selection}>
          <SettingsScreen />
        </ProjectSelectionProvider>
      </QueryClientProvider>
    </BrowserRouter>,
  );
}

describe('SettingsScreen', () => {
  beforeEach(() => {
    deleteProject.mockClear();
    listProjects.mockReset();
    listProjects.mockResolvedValue([]);
    setActiveProjectId.mockClear();
    window.history.replaceState(null, '', '/settings');
  });

  it('shows the provider settings panel on the Provider Settings tab', async () => {
    const ue = userEvent.setup();
    renderScreen();

    expect(screen.getByTestId('provider-settings-panel')).not.toBeVisible();
    await ue.click(screen.getByRole('tab', { name: 'Providers' }));
    expect(screen.getByTestId('provider-settings-panel')).toBeVisible();
    // General content is hidden while another tab is active.
    const generalPanelId = screen
      .getByRole('tab', { name: 'General' })
      .getAttribute('aria-controls');
    expect(document.getElementById(generalPanelId ?? '')).toHaveAttribute('hidden');
  });

  it('opens the Provider Settings tab from a ?tab=providers deep link', () => {
    window.history.replaceState(null, '', '/settings?tab=providers');
    renderScreen();
    expect(screen.getByRole('tab', { name: 'Providers' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('provider-settings-panel')).toBeVisible();
  });

  it('opens the Integrations tab from a ?tab=integrations deep link (the C2 OAuth-callback landing)', () => {
    window.history.replaceState(null, '', '/settings?tab=integrations');
    renderScreen();
    expect(screen.getByRole('tab', { name: 'Integrations' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByTestId('integration-settings-panel')).toBeVisible();
    const panelId = screen.getByRole('tab', { name: 'Integrations' }).getAttribute('aria-controls');
    expect(document.getElementById(panelId ?? '')).toContainElement(
      screen.getByTestId('integration-settings-panel'),
    );
  });

  it('shows the integrations panel when the Integrations tab is clicked', async () => {
    const ue = userEvent.setup();
    renderScreen();

    // Not mounted until selected: the panel owns a connection list that fans
    // out into per-connection queries and a 3s backfill poll, so mounting it
    // behind every other tab issued those requests for a reader on General.
    expect(screen.queryByTestId('integration-settings-panel')).toBeNull();
    await ue.click(screen.getByRole('tab', { name: 'Integrations' }));
    expect(screen.getByTestId('integration-settings-panel')).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Integrations' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('falls back to General on an unknown ?tab value', () => {
    window.history.replaceState(null, '', '/settings?tab=nonsense');
    renderScreen();
    expect(screen.getByRole('tab', { name: 'General' })).toHaveAttribute('aria-selected', 'true');
  });

  it('moves down the section rail on desktop and along it as a row below desktop', async () => {
    const ue = userEvent.setup();
    const desktop = (wide: boolean) =>
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: wide && query === '(min-width: 981px)',
        addEventListener: () => {},
        removeEventListener: () => {},
      }));
    desktop(true);
    const { unmount } = renderScreen();
    const general = screen.getByRole('tab', { name: 'General' });
    general.focus();
    await ue.keyboard('{ArrowRight}');
    expect(general).toHaveAttribute('aria-selected', 'true');
    await ue.keyboard('{ArrowDown}');
    expect(screen.getByRole('tab', { name: 'Alerts' })).toHaveAttribute('aria-selected', 'true');
    await ue.keyboard('{End}');
    expect(screen.getByRole('tab', { name: 'API keys' })).toHaveAttribute('aria-selected', 'true');
    unmount();

    desktop(false);
    window.history.replaceState(null, '', '/settings');
    renderScreen();
    screen.getByRole('tab', { name: 'General' }).focus();
    await ue.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Alerts' })).toHaveAttribute('aria-selected', 'true');
    vi.unstubAllGlobals();
  });

  it('hides project deletion from a role that may not delete', () => {
    renderScreen({ role: 'member' });

    expect(screen.queryByRole('button', { name: /delete project/i })).not.toBeInTheDocument();
  });

  it('deletes the active project after confirmation', async () => {
    const ue = userEvent.setup();
    renderScreen();

    await ue.click(screen.getByRole('button', { name: /delete project/i }));
    const dialog = screen.getByRole('alertdialog', { name: `Delete ${activeProject.name}?` });
    await ue.click(within(dialog).getByRole('button', { name: 'Delete project' }));

    expect(deleteProject).toHaveBeenCalledWith(activeProject.id);
  });

  it('says inside the dialog why a project could not be deleted', async () => {
    const reason = 'Wait for running audits, crawls and Agent replies to finish';
    deleteProject.mockRejectedValueOnce(
      new ApiError({ message: reason, status: 409, body: '', code: 'project_work_running' }),
    );
    const ue = userEvent.setup();
    window.history.replaceState(null, '', '/settings?tab=workspace');
    renderScreen({ entitlement: { grants: ['project_deletion'] } });

    await ue.click(screen.getByRole('button', { name: /delete project/i }));
    const dialog = screen.getByRole('alertdialog', { name: `Delete ${activeProject.name}?` });
    await ue.click(within(dialog).getByRole('button', { name: 'Delete project' }));
    expect(await within(dialog).findByText(reason)).toBeInTheDocument();
    await ue.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText(reason)).toBeNull());
  });

  it('selects a project from the refreshed list after deletion', async () => {
    listProjects.mockResolvedValue([nextProject]);
    const ue = userEvent.setup();
    renderScreen();

    await ue.click(screen.getByRole('button', { name: /delete project/i }));
    const dialog = screen.getByRole('alertdialog', { name: `Delete ${activeProject.name}?` });
    await ue.click(within(dialog).getByRole('button', { name: 'Delete project' }));

    await waitFor(() => expect(setActiveProjectId).toHaveBeenCalledWith(nextProject.id));
    await waitFor(() =>
      expect(window.location.pathname + window.location.search).toBe(
        `/settings?project=${nextProject.id}`,
      ),
    );
  });
});
