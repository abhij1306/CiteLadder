import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { ApiError } from '@/lib/api/errors';
import { providersApi } from '@/lib/api/providers';
import { runsApi } from '@/lib/api/runs';
import { ActiveProjectScopeProvider } from '@/lib/project/active-project-scope';
import { makeProject } from '@/test/fixtures/project';
import { renderWithProviders, selectionAs } from '@/test/render';

import { AuditSchedules } from './audit-schedules';

vi.mock('@/lib/api/providers', () => ({ providersApi: { listConnections: vi.fn() } }));

const listConnections = vi.mocked(providersApi.listConnections);
/** A tested connection that routes these engines. */
const tested = (...engines: string[]) =>
  [
    {
      active: true,
      api_key_set: true,
      last_test_status: 'ok',
      routes: engines.map((logical_engine) => ({ logical_engine })),
    },
  ] as never;
// The schedule descriptors read through runsApi, so the transport is stubbed there.
const createSchedule = vi.spyOn(runsApi, 'createSchedule');
const listSchedules = vi.spyOn(runsApi, 'listSchedules');
const updateSchedule = vi.spyOn(runsApi, 'updateSchedule');
const deleteSchedule = vi.spyOn(runsApi, 'deleteSchedule');
const WORKSPACE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
let workspaceId = WORKSPACE_ID;

function RoutedSchedules(props: ComponentProps<typeof AuditSchedules>) {
  return (
    <ActiveProjectScopeProvider
      project={makeProject({ id: props.projectId, workspace_id: workspaceId })}
    >
      <AuditSchedules {...props} />
    </ActiveProjectScopeProvider>
  );
}

describe('AuditSchedules', () => {
  beforeEach(() => {
    workspaceId = WORKSPACE_ID;
    createSchedule.mockReset();
    listSchedules.mockReset();
    updateSchedule.mockReset();
    deleteSchedule.mockReset();
    listSchedules.mockResolvedValue([]);
    createSchedule.mockResolvedValue(null as never);
    listConnections.mockReset();
    listConnections.mockResolvedValue(tested('chatgpt', 'gemini'));
  });

  it('draws the form once the schedules above it are known', async () => {
    let answer: (schedules: []) => void = () => {};
    listSchedules.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    renderWithProviders(
      <RoutedSchedules projectId="11111111-1111-4111-8111-111111111111" promptSets={[]} />,
    );
    expect(screen.getByRole('heading', { name: 'Scheduled audits' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'New schedule' })).toBeNull();

    answer([]);
    expect(await screen.findByRole('heading', { name: 'New schedule' })).toBeVisible();
  });

  it('preserves the schedule payload while shared controls own its inputs', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <RoutedSchedules
        projectId="11111111-1111-4111-8111-111111111111"
        promptSets={[
          {
            id: '66666666-6666-4666-8666-666666666666',
            name: 'Commerce Buyer Prompts',
            kind: 'commerce',
            created_at: '2026-10-01T00:00:00Z',
          } as never,
          {
            id: '22222222-2222-4222-8222-222222222222',
            name: 'Core prompts',
            kind: 'brand',
            created_at: '2026-01-01T00:00:00Z',
          } as never,
        ]}
      />,
    );

    await user.click(await screen.findByRole('combobox', { name: 'Cadence' }));
    await user.click(screen.getByRole('option', { name: 'Every N minutes' }));
    await user.clear(screen.getByLabelText('Minutes'));
    await user.type(screen.getByLabelText('Minutes'), '15');
    await user.click(await screen.findByRole('checkbox', { name: 'Gemini API' }));
    await user.click(screen.getByRole('button', { name: 'Schedule audit' }));
    expect(createSchedule).not.toHaveBeenCalled();
    const confirm = screen.getByRole('dialog', { name: 'Schedule this audit?' });
    expect(confirm).toHaveTextContent('Every 15 minutes · Core prompts · Brand visibility');
    await user.click(within(confirm).getByRole('button', { name: 'Schedule audit' }));

    await waitFor(() =>
      expect(createSchedule).toHaveBeenCalledWith(
        '11111111-1111-4111-8111-111111111111',
        expect.objectContaining({
          prompt_set_id: '22222222-2222-4222-8222-222222222222',
          audit_scope: 'brand',
          cadence: 'every_n_minutes',
          interval_minutes: 15,
          engines: ['chatgpt', 'gemini'],
        }),
        { workspaceId: WORKSPACE_ID },
      ),
    );
    await waitFor(() => expect(listSchedules).toHaveBeenCalledTimes(2));
  });

  it('asks for a prompt set when none is chosen, and schedules once one is', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <RoutedSchedules
        projectId="11111111-1111-4111-8111-111111111111"
        promptSets={[
          {
            id: '66666666-6666-4666-8666-666666666666',
            name: 'Commerce Buyer Prompts',
            kind: 'commerce',
            created_at: '2026-10-01T00:00:00Z',
          } as never,
        ]}
      />,
    );
    const select = await screen.findByRole('combobox', { name: 'Prompt set' });
    expect(select).toHaveTextContent('Choose a prompt set');
    expect(screen.getByRole('button', { name: 'Schedule audit' })).toBeDisabled();

    await user.click(select);
    await user.click(screen.getByRole('option', { name: 'Commerce Buyer Prompts' }));
    expect(select).toHaveTextContent('Commerce Buyer Prompts');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Schedule audit' })).toBeEnabled(),
    );
  });

  it('offers no engine and schedules nothing while no provider is connected', async () => {
    listConnections.mockResolvedValue([]);
    renderWithProviders(
      <RoutedSchedules
        projectId="11111111-1111-4111-8111-111111111111"
        promptSets={[
          {
            id: '22222222-2222-4222-8222-222222222222',
            name: 'Core prompts',
            kind: 'brand',
            created_at: '2026-01-01T00:00:00Z',
          } as never,
        ]}
      />,
    );

    expect(
      await screen.findByText(
        'No configured engines. Connect a provider in Settings, Providers to schedule an audit.',
      ),
    ).toBeVisible();
    expect(screen.queryByRole('checkbox', { name: 'ChatGPT API' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Schedule audit' })).toBeDisabled();
  });

  it('reports a failed schedules read without calling the list empty', async () => {
    listSchedules.mockRejectedValue(
      new ApiError({ message: 'Schedules are unavailable.', status: 400, body: '' }),
    );
    renderWithProviders(
      <RoutedSchedules projectId="11111111-1111-4111-8111-111111111111" promptSets={[]} />,
    );
    expect(await screen.findByText('Schedules are unavailable.')).toBeVisible();
    expect(screen.queryByText('No scheduled audits yet.')).toBeNull();
  });

  it('offers no Resume for a one-time schedule that already ran', async () => {
    listSchedules.mockResolvedValue([
      {
        id: '55555555-5555-4555-8555-555555555555',
        cadence: 'one_time',
        engines: ['chatgpt'],
        enabled: false,
        failure_count: 0,
        last_error: '',
        audit_scope: 'brand',
        next_run_at: null,
      } as never,
    ]);
    renderWithProviders(
      <RoutedSchedules projectId="11111111-1111-4111-8111-111111111111" promptSets={[]} />,
    );
    expect(await screen.findByText(/Ran once/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  });

  it('resumes a paused schedule by enabling it, after saying why it paused', async () => {
    const user = userEvent.setup();
    const projectId = '11111111-1111-4111-8111-111111111111';
    listSchedules.mockResolvedValue([
      {
        id: '44444444-4444-4444-8444-444444444444',
        cadence: 'weekly',
        engines: ['chatgpt'],
        enabled: false,
        failure_count: 3,
        last_error: 'execution_credentials_unavailable',
        audit_scope: 'brand',
        next_run_at: null,
      } as never,
    ]);
    updateSchedule.mockResolvedValue(null as never);
    renderWithProviders(<RoutedSchedules projectId={projectId} promptSets={[]} />);

    expect(await screen.findByText(/Paused/)).toBeVisible();
    expect(screen.getByRole('listitem')).toHaveTextContent(
      'Weekly · Removed prompt set · Brand visibility · ChatGPT API',
    );
    await user.click(screen.getByRole('button', { name: 'Resume' }));

    await waitFor(() =>
      expect(updateSchedule).toHaveBeenCalledWith(
        {
          projectId,
          scheduleId: '44444444-4444-4444-8444-444444444444',
          input: { enabled: true },
        },
        { workspaceId: WORKSPACE_ID },
      ),
    );
  });

  it('pauses, edits and deletes a schedule from its menu', async () => {
    const user = userEvent.setup();
    const projectId = '11111111-1111-4111-8111-111111111111';
    const scheduleId = '44444444-4444-4444-8444-444444444444';
    listSchedules.mockResolvedValue([
      {
        id: scheduleId,
        prompt_set_id: '22222222-2222-4222-8222-222222222222',
        cadence: 'weekly',
        interval_minutes: null,
        timezone: 'Asia/Kolkata',
        engines: ['chatgpt'],
        market_ids: [null],
        enabled: true,
        failure_count: 0,
        last_error: '',
        audit_scope: 'brand',
        next_run_at: '2026-12-10T00:00:00Z',
      } as never,
    ]);
    updateSchedule.mockResolvedValue(null as never);
    deleteSchedule.mockResolvedValue(undefined);
    renderWithProviders(
      <RoutedSchedules
        projectId={projectId}
        promptSets={[
          {
            id: '22222222-2222-4222-8222-222222222222',
            name: 'Core prompts',
            kind: 'brand',
            created_at: '2026-01-01T00:00:00Z',
          } as never,
        ]}
      />,
    );
    const scope = { workspaceId: WORKSPACE_ID };

    await user.click(await screen.findByRole('button', { name: 'Schedule actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Pause' }));
    await waitFor(() =>
      expect(updateSchedule).toHaveBeenCalledWith(
        { projectId, scheduleId, input: { enabled: false } },
        scope,
      ),
    );

    await user.click(screen.getByRole('button', { name: 'Schedule actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
    const editor = screen.getByRole('dialog', { name: 'Edit schedule' });
    await user.click(within(editor).getByRole('combobox', { name: 'Cadence' }));
    await user.click(screen.getByRole('option', { name: 'Daily' }));
    await user.click(within(editor).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(updateSchedule).toHaveBeenLastCalledWith(
        {
          projectId,
          scheduleId,
          input: {
            prompt_set_id: '22222222-2222-4222-8222-222222222222',
            audit_scope: 'brand',
            cadence: 'daily',
            interval_minutes: null,
            timezone: 'Asia/Kolkata',
            engines: ['chatgpt'],
            market_ids: [null],
          },
        },
        scope,
      ),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await user.click(screen.getByRole('button', { name: 'Schedule actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(deleteSchedule).not.toHaveBeenCalled();
    await user.click(
      within(screen.getByRole('alertdialog', { name: 'Delete this schedule?' })).getByRole(
        'button',
        {
          name: 'Delete schedule',
        },
      ),
    );
    await waitFor(() => expect(deleteSchedule).toHaveBeenCalledWith(projectId, scheduleId, scope));
  });

  it('offers no Edit for the market probe schedule, which Perception owns', async () => {
    const user = userEvent.setup();
    listSchedules.mockResolvedValue([
      {
        id: '33333333-3333-4333-8333-333333333333',
        cadence: 'weekly',
        engines: ['chatgpt'],
        market_ids: [null],
        enabled: true,
        failure_count: 0,
        last_error: '',
        audit_scope: 'probe',
        next_run_at: '2026-12-10T00:00:00Z',
      } as never,
    ]);
    renderWithProviders(
      <RoutedSchedules projectId="11111111-1111-4111-8111-111111111111" promptSets={[]} />,
    );
    await user.click(await screen.findByRole('button', { name: 'Schedule actions' }));
    expect(screen.getByRole('menuitem', { name: 'Pause' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull();
  });

  it('shows a viewer the schedules and why one paused, with nothing to schedule or resume', async () => {
    listSchedules.mockResolvedValue([
      {
        id: '44444444-4444-4444-8444-444444444444',
        prompt_set_id: '22222222-2222-4222-8222-222222222222',
        cadence: 'weekly',
        engines: ['chatgpt'],
        enabled: false,
        failure_count: 3,
        last_error: 'execution_credentials_unavailable',
        audit_scope: 'commerce',
        next_run_at: null,
      } as never,
    ]);
    renderWithProviders(
      <RoutedSchedules
        projectId="11111111-1111-4111-8111-111111111111"
        promptSets={[
          {
            id: '22222222-2222-4222-8222-222222222222',
            name: 'Core prompts',
            kind: 'brand',
            created_at: '2026-01-01T00:00:00Z',
          } as never,
        ]}
      />,
      { projectSelection: selectionAs('viewer') },
    );

    expect(await screen.findByText(/Paused/)).toBeVisible();
    expect(screen.getByRole('listitem')).toHaveTextContent(
      'Weekly · Core prompts · Commerce AI Shelf · ChatGPT APIPausedNo provider key is connected for its engines',
    );
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Schedule actions' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Schedule audit' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Cadence' })).toBeNull();
  });

  it('does not reuse a fresh schedules cache entry after a workspace transition', async () => {
    const projectId = '11111111-1111-4111-8111-111111111111';
    const otherWorkspace = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const view = () => <RoutedSchedules projectId={projectId} promptSets={[]} />;
    const { rerender } = renderWithProviders(view());
    await screen.findByText('No scheduled audits yet.');
    let release!: (schedules: Awaited<ReturnType<typeof runsApi.listSchedules>>) => void;
    listSchedules.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    workspaceId = otherWorkspace;
    rerender(view());
    await waitFor(() =>
      expect(listSchedules).toHaveBeenCalledWith(projectId, {
        signal: expect.any(AbortSignal),
        workspaceId: otherWorkspace,
      }),
    );
    expect(screen.queryByText('No scheduled audits yet.')).not.toBeInTheDocument();
    release([]);
    await screen.findByText('No scheduled audits yet.');
    workspaceId = WORKSPACE_ID;
    rerender(view());
    expect(screen.getByText('No scheduled audits yet.')).toBeVisible();
    expect(listSchedules).toHaveBeenCalledTimes(2);
  });
});
