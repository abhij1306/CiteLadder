import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { ApiError } from '@/lib/api/errors';
import { projectsApi } from '@/lib/api/projects';
import { promptsApi } from '@/lib/api/prompts';
import { providersApi } from '@/lib/api/providers';
import { queryKeys } from '@/lib/api/query-keys';
import { runsApi } from '@/lib/api/runs';
import { ActiveProjectScopeProvider } from '@/lib/project/active-project-scope';
import { makeProject } from '@/test/fixtures/project';
import { makeFormLimits } from '@/test/fixtures/prompts';
import { providerCatalogFixture } from '@/test/provider-catalog-fixture';
import { renderWithProviders } from '@/test/render';

import { LaunchDialog } from './launch-dialog';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SCOPE_PROJECT = makeProject({ id: PROJECT_ID, workspace_id: WORKSPACE_ID });
const PROMPT_SET_ID = '22222222-2222-4222-8222-222222222222';
const PROMPT_IDS = ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444'];

const DEFAULT_MARKET = {
  id: null,
  label: 'United States · English',
  country_code: 'US',
  language_code: 'en',
  is_default: true,
  created_at: null,
};
const GERMANY = {
  id: '55555555-5555-4555-8555-555555555555',
  label: 'Germany · German',
  country_code: 'DE',
  language_code: 'de',
  is_default: false,
  created_at: '2026-10-10T00:00:00Z',
};

function RoutedLaunchDialog(props: ComponentProps<typeof LaunchDialog>) {
  return (
    <ActiveProjectScopeProvider project={SCOPE_PROJECT}>
      <LaunchDialog {...props} />
    </ActiveProjectScopeProvider>
  );
}

const ESTIMATE = {
  execution_count: 14,
  prompt_count: 7,
  repetition_count: 2,
  engine_count: 1,
  market_count: 1,
  maximum_attempt_count: 42,
  maximum_wall_clock_seconds: 900,
  cost_status: 'complete',
  estimated_total_cost_microusd: 123_400,
};

function listed(sets: unknown[], limits = makeFormLimits()) {
  return { prompt_sets: sets, limits };
}

function stubApis(estimate: unknown = undefined) {
  vi.spyOn(promptsApi, 'listPromptSets').mockResolvedValue(
    listed([
      {
        id: '66666666-6666-4666-8666-666666666666',
        name: 'Commerce Buyer Prompts',
        kind: 'commerce',
        prompt_count: 2,
        created_at: '2026-10-01T00:00:00Z',
      },
      {
        id: PROMPT_SET_ID,
        name: 'Brand portfolio',
        kind: 'brand',
        prompt_count: 7,
        created_at: '2026-01-01T00:00:00Z',
      },
    ]) as never,
  );
  vi.spyOn(providersApi, 'listConnections').mockResolvedValue([
    {
      api_key_set: true,
      active: true,
      last_test_status: 'ok',
      routes: [{ logical_engine: 'chatgpt' }],
    },
  ] as never);
  vi.spyOn(runsApi, 'estimateAudit').mockResolvedValue(estimate as never);
  vi.spyOn(projectsApi, 'listMarkets').mockResolvedValue([DEFAULT_MARKET]);
  return vi.spyOn(runsApi, 'launchAudit').mockResolvedValue([{ id: 'audit' }] as never);
}

function openTab(name: RegExp) {
  fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0 });
}

async function selectEngineAndLaunch() {
  fireEvent.click(await screen.findByRole('checkbox', { name: 'ChatGPT API' }));
  fireEvent.click(screen.getByRole('button', { name: 'Launch run' }));
}

describe('Prompt set field', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reports a failed prompt-set read with a retry instead of "no prompt set yet"', async () => {
    stubApis();
    vi.mocked(promptsApi.listPromptSets).mockRejectedValueOnce(
      new ApiError({ message: 'Prompt sets are unavailable right now.', status: 400, body: '' }),
    );
    renderWithProviders(
      <RoutedLaunchDialog open onOpenChange={() => undefined} projectId={PROJECT_ID} />,
    );

    expect(await screen.findByText('Prompt sets are unavailable right now.')).toBeVisible();
    expect(screen.queryByText(/No prompt set yet/u)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('combobox', { name: 'Prompt set' })).toBeVisible();
  });
});

describe('Repetitions', () => {
  afterEach(() => vi.restoreAllMocks());

  it('states and enforces the repetition range the prompt-set list carries', async () => {
    const launch = stubApis();
    vi.mocked(promptsApi.listPromptSets).mockResolvedValue(
      listed(
        [
          {
            id: PROMPT_SET_ID,
            name: 'Brand portfolio',
            kind: 'brand',
            prompt_count: 7,
            created_at: '2026-01-01T00:00:00Z',
          },
        ],
        makeFormLimits({ audit_repetitions_min: 2, audit_repetitions_max: 4 }),
      ) as never,
    );
    renderWithProviders(
      <RoutedLaunchDialog open onOpenChange={() => undefined} projectId={PROJECT_ID} />,
    );

    const field = await screen.findByRole('spinbutton', { name: 'Repetitions' });
    await waitFor(() => expect(field).toHaveAttribute('max', '4'));
    fireEvent.change(field, { target: { value: '9' } });
    fireEvent.blur(field);
    expect(field).toHaveValue(4);
    await selectEngineAndLaunch();
    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith(expect.objectContaining({ repetitions: 4 }), {
        workspaceId: WORKSPACE_ID,
      }),
    );
  });
});

describe('Consumer engine selection', () => {
  afterEach(() => vi.restoreAllMocks());

  it('defaults once, preserves deselection on refetch, and launches all seven independently', async () => {
    const launch = stubApis(ESTIMATE);
    const engines = [
      'chatgpt_search',
      'gemini_consumer',
      'google_ai_overview',
      'google_ai_mode',
      'chatgpt',
      'gemini',
      'claude',
    ];
    vi.mocked(providersApi.listConnections).mockResolvedValue([
      {
        active: true,
        api_key_set: true,
        last_test_status: 'ok',
        routes: engines.map((logical_engine) => ({ logical_engine, active: true })),
      },
    ] as never);
    const { queryClient } = renderWithProviders(
      <RoutedLaunchDialog
        open
        onOpenChange={() => undefined}
        projectId={PROJECT_ID}
        fixedPromptIds={PROMPT_IDS}
      />,
    );
    const search = await screen.findByRole('checkbox', { name: 'ChatGPT Search' });
    await waitFor(() => expect(search).toBeChecked());
    expect(screen.getByRole('checkbox', { name: 'Google AI Mode' })).toBeChecked();
    openTab(/^Direct APIs/);
    expect(screen.getByRole('checkbox', { name: 'ChatGPT API' })).not.toBeChecked();
    openTab(/^DataForSEO/);
    fireEvent.click(screen.getByRole('checkbox', { name: 'ChatGPT Search' }));
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.providers.connections(WORKSPACE_ID),
      });
    });
    const deselected = screen.getByRole('checkbox', { name: 'ChatGPT Search' });
    expect(deselected).not.toBeChecked();
    fireEvent.click(deselected);
    openTab(/^Direct APIs/);
    for (const name of ['ChatGPT API', 'Gemini API', 'Claude API']) {
      fireEvent.click(screen.getByRole('checkbox', { name }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Launch run' }));
    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith(
        expect.objectContaining({
          engines: expect.arrayContaining(engines),
        }),
        { workspaceId: WORKSPACE_ID },
      ),
    );
    expect(vi.mocked(launch).mock.calls[0]![0].engines).toHaveLength(7);
  });
});

describe('Market selection', () => {
  afterEach(() => vi.restoreAllMocks());

  it('launches one run when Launch run is double-clicked', async () => {
    const launch = stubApis(ESTIMATE);
    renderWithProviders(
      <RoutedLaunchDialog
        open
        onOpenChange={() => undefined}
        projectId={PROJECT_ID}
        fixedPromptIds={PROMPT_IDS}
      />,
    );
    fireEvent.click(await screen.findByRole('checkbox', { name: 'ChatGPT API' }));
    const button = screen.getByRole('button', { name: 'Launch run' });
    await waitFor(() => expect(button).toBeEnabled());
    act(() => {
      fireEvent.click(button, { detail: 1 });
      fireEvent.click(button, { detail: 2 });
    });
    await waitFor(() => expect(launch).toHaveBeenCalled());
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('says a run may have started when no answer comes back', async () => {
    const launch = stubApis(ESTIMATE);
    launch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    renderWithProviders(
      <RoutedLaunchDialog
        open
        onOpenChange={() => undefined}
        projectId={PROJECT_ID}
        fixedPromptIds={PROMPT_IDS}
      />,
    );
    await selectEngineAndLaunch();
    expect(await screen.findByText(/the run may have started/)).toBeVisible();
  });

  it('launches the default market alone unless more are picked', async () => {
    const launch = stubApis(ESTIMATE);
    renderWithProviders(
      <RoutedLaunchDialog
        open
        onOpenChange={() => undefined}
        projectId={PROJECT_ID}
        fixedPromptIds={PROMPT_IDS}
      />,
    );
    await selectEngineAndLaunch();
    await waitFor(() => expect(launch).toHaveBeenCalled());
    expect(vi.mocked(launch).mock.calls[0]![0].market_ids).toEqual([null]);
    expect(screen.queryByRole('group', { name: /Markets/ })).not.toBeInTheDocument();
  });

  it('launches one run per picked market and refuses an empty market set', async () => {
    const launch = stubApis(ESTIMATE);
    vi.mocked(projectsApi.listMarkets).mockResolvedValue([DEFAULT_MARKET, GERMANY]);
    renderWithProviders(
      <RoutedLaunchDialog
        open
        onOpenChange={() => undefined}
        projectId={PROJECT_ID}
        fixedPromptIds={PROMPT_IDS}
      />,
    );
    fireEvent.click(await screen.findByRole('checkbox', { name: 'ChatGPT API' }));
    const fallback = await screen.findByRole('button', { name: 'United States · English' });
    fireEvent.click(fallback);
    expect(screen.getByRole('button', { name: 'Launch run' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Germany · German' }));
    fireEvent.click(fallback);
    fireEvent.click(screen.getByRole('button', { name: 'Launch run' }));
    await waitFor(() => expect(launch).toHaveBeenCalled());
    expect(vi.mocked(launch).mock.calls[0]![0].market_ids).toEqual([GERMANY.id, null]);
  });
});

describe('Inline provider setup', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps every key field open in its tab and offers save once a key is typed', async () => {
    stubApis();
    vi.spyOn(providersApi, 'getCatalog').mockResolvedValue(providerCatalogFixture as never);
    vi.spyOn(providersApi, 'getConnectionStates').mockResolvedValue({
      workspace_id: WORKSPACE_ID,
      providers: [],
    } as never);
    renderWithProviders(
      <RoutedLaunchDialog
        open
        onOpenChange={() => undefined}
        projectId={PROJECT_ID}
        fixedPromptIds={PROMPT_IDS}
      />,
    );

    const claude = await screen.findByRole('checkbox', { name: 'Claude API' });
    expect(claude).toBeDisabled();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    const key = screen.getByLabelText('Anthropic API key');
    expect(screen.getByText('Connected')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Save & test' })).toBeNull();
    fireEvent.change(key, { target: { value: 'sk-ant' } });
    expect(screen.getByRole('button', { name: 'Save & test' })).toBeEnabled();

    openTab(/^DataForSEO/);
    expect(await screen.findByLabelText('DataForSEO API login')).toBeVisible();
    expect(screen.getByLabelText('Anthropic API key')).not.toBeVisible();
  });
});

describe('Verified key without engine routes', () => {
  afterEach(() => vi.restoreAllMocks());

  it('offers to enable a verified DataForSEO key that routes no engines yet', async () => {
    stubApis();
    vi.mocked(providersApi.listConnections).mockResolvedValue([
      {
        id: 'dfs',
        transport_provider: 'dataforseo',
        api_key_set: true,
        active: true,
        last_test_status: 'ok',
        routes: [],
      },
    ] as never);
    const update = vi
      .spyOn(providersApi, 'updateConnection')
      .mockResolvedValue({ id: 'dfs' } as never);
    vi.spyOn(providersApi, 'getConnectionStates').mockResolvedValue({
      workspace_id: WORKSPACE_ID,
      providers: [],
    } as never);
    renderWithProviders(
      <RoutedLaunchDialog
        open
        onOpenChange={() => undefined}
        projectId={PROJECT_ID}
        fixedPromptIds={PROMPT_IDS}
      />,
    );

    await screen.findByRole('tab', { name: /^DataForSEO/ });
    openTab(/^DataForSEO/);
    expect(await screen.findByRole('checkbox', { name: 'Gemini' })).toBeDisabled();
    expect(screen.queryByText('Not working')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Enable' }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    const [id, body] = update.mock.calls[0] ?? [];
    expect([id, body?.routes?.map((route) => route.logical_engine)]).toEqual([
      'dfs',
      ['chatgpt_search', 'gemini_consumer', 'google_ai_overview', 'google_ai_mode'],
    ]);
  });
});

describe('Engine availability changes', () => {
  afterEach(() => vi.restoreAllMocks());

  it('drops a selected engine from the picker and payload when its route goes inactive', async () => {
    stubApis(ESTIMATE);
    const connection = (active: boolean) => [
      {
        active: true,
        api_key_set: true,
        last_test_status: 'ok',
        routes: [
          { logical_engine: 'chatgpt_search', active },
          { logical_engine: 'chatgpt', active: true },
        ],
      },
    ];
    vi.mocked(providersApi.listConnections).mockResolvedValue(connection(true) as never);
    const { queryClient } = renderWithProviders(
      <RoutedLaunchDialog
        open
        onOpenChange={() => undefined}
        projectId={PROJECT_ID}
        fixedPromptIds={PROMPT_IDS}
      />,
    );
    const search = await screen.findByRole('checkbox', { name: 'ChatGPT Search' });
    await waitFor(() => expect(search).toBeChecked());

    vi.mocked(providersApi.listConnections).mockResolvedValue(connection(false) as never);
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.providers.connections(WORKSPACE_ID),
      });
    });

    expect(await screen.findByRole('checkbox', { name: 'ChatGPT Search' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'ChatGPT Search' })).not.toBeChecked();
    const launch = screen.getByRole('button', { name: 'Launch run' });
    expect(launch).toBeDisabled();
    expect(launch).toHaveAccessibleDescription('Choose at least one engine to launch a run.');
  });
});

describe('LaunchDialog fixed prompt selection', () => {
  afterEach(() => vi.restoreAllMocks());

  it('locks the field and shows the selection the prompt_ids payload uses', async () => {
    const launch = stubApis();

    renderWithProviders(
      <RoutedLaunchDialog
        open
        onOpenChange={() => undefined}
        projectId={PROJECT_ID}
        fixedPromptIds={PROMPT_IDS}
        auditScope="commerce"
      />,
    );

    expect(await screen.findByText('2 selected prompts')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    await selectEngineAndLaunch();

    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith(
        {
          project_id: PROJECT_ID,
          prompt_ids: PROMPT_IDS,
          engines: ['chatgpt'],
          market_ids: [null],
          repetitions: expect.any(Number),
          audit_scope: 'commerce',
        },
        { workspaceId: WORKSPACE_ID },
      ),
    );
  });

  it('locks fixed prompts under their label and launches those same prompts', async () => {
    const launch = stubApis();

    renderWithProviders(
      <RoutedLaunchDialog
        open
        onOpenChange={() => undefined}
        projectId={PROJECT_ID}
        fixedPromptIds={PROMPT_IDS}
        promptSelectionLabel="Commerce Product Visibility"
      />,
    );

    expect(await screen.findByText('Commerce Product Visibility')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    await selectEngineAndLaunch();

    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt_ids: PROMPT_IDS,
          audit_scope: 'brand',
        }),
        { workspaceId: WORKSPACE_ID },
      ),
    );
  });
});

describe('LaunchDialog prompt batching', () => {
  afterEach(() => vi.restoreAllMocks());

  function setWithPrompts(count: number) {
    return listed([
      {
        id: '66666666-6666-4666-8666-666666666666',
        name: 'Commerce Buyer Prompts',
        kind: 'commerce',
        prompt_count: 0,
        prompts: [],
        created_at: '2026-10-01T00:00:00Z',
      },
      {
        id: PROMPT_SET_ID,
        name: 'Brand portfolio',
        kind: 'brand',
        created_at: '2026-01-01T00:00:00Z',
        prompt_count: count,
        prompts: Array.from({ length: count }, (_, index) => ({
          id: `prompt-${String(index).padStart(2, '0')}`,
          text: `Prompt ${index}`,
          enabled: true,
          status: 'active',
          created_at: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00Z`,
        })),
      },
    ]);
  }

  it('runs a chosen batch of ten as an explicit prompt id list', async () => {
    const user = userEvent.setup();
    const launch = stubApis();
    vi.spyOn(promptsApi, 'listPromptSets').mockResolvedValue(setWithPrompts(23) as never);

    renderWithProviders(
      <RoutedLaunchDialog open onOpenChange={() => undefined} projectId={PROJECT_ID} />,
    );

    const batchSelect = await screen.findByLabelText(/Prompts to run/);
    await user.click(batchSelect);
    expect(screen.getByRole('option', { name: 'All 23 prompts' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Prompts 21-23' })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: 'Prompts 11-20' }));
    await selectEngineAndLaunch();

    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt_ids: Array.from({ length: 10 }, (_, index) => `prompt-${index + 10}`),
        }),
        { workspaceId: WORKSPACE_ID },
      ),
    );
    expect(launch.mock.calls[0]![0]).not.toHaveProperty('prompt_set_id');
  });

  it('runs the whole set by default, and offers no batching below one batch', async () => {
    const launch = stubApis();
    vi.spyOn(promptsApi, 'listPromptSets').mockResolvedValue(setWithPrompts(7) as never);

    renderWithProviders(
      <RoutedLaunchDialog open onOpenChange={() => undefined} projectId={PROJECT_ID} />,
    );

    await screen.findByRole('checkbox', { name: 'ChatGPT API' });
    expect(screen.queryByLabelText(/Prompts to run/)).not.toBeInTheDocument();
    await selectEngineAndLaunch();

    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith(
        expect.objectContaining({ prompt_set_id: PROMPT_SET_ID }),
        { workspaceId: WORKSPACE_ID },
      ),
    );
  });

  it('does not turn a stale batch selection into a whole-set launch after refresh', async () => {
    const user = userEvent.setup();
    const launch = stubApis();
    vi.spyOn(promptsApi, 'listPromptSets').mockResolvedValue(setWithPrompts(23) as never);

    const { queryClient } = renderWithProviders(
      <RoutedLaunchDialog open onOpenChange={() => undefined} projectId={PROJECT_ID} />,
    );

    await user.click(await screen.findByLabelText(/Prompts to run/));
    await user.click(screen.getByRole('option', { name: 'Prompts 21-23' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'ChatGPT API' }));
    expect(screen.getByRole('button', { name: 'Launch run' })).toBeEnabled();

    act(() => {
      queryClient.setQueryData(
        queryKeys.prompts.sets({ workspaceId: WORKSPACE_ID, projectId: PROJECT_ID }),
        setWithPrompts(7),
      );
    });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Launch run' })).toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Launch run' }));
    expect(launch).not.toHaveBeenCalled();

    const recoverySelect = screen.getByLabelText(/Prompts to run/);
    await user.click(recoverySelect);
    expect(screen.getByRole('option', { name: 'All 7 prompts' })).toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: 'All 7 prompts' }));
    expect(screen.getByRole('button', { name: 'Launch run' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Launch run' }));
    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith(
        expect.objectContaining({ prompt_set_id: PROMPT_SET_ID }),
        { workspaceId: WORKSPACE_ID },
      ),
    );
  });
});
