import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vite-plus/test';

import { FilterBar } from '@/components/ui/filter-bar';
import type { ProjectMarket } from '@citeladder/contracts/markets';
import type { VisibilityView } from '@/lib/visibility/dashboard';
import { chooseFilterOption } from '@/test/all-filters';
import { renderWithProviders as render } from '@/test/render';

import { VisibilityActions, useVisibilityFilterMenu } from './visibility-toolbar';

type MenuProps = Parameters<typeof useVisibilityFilterMenu>[0];
type Run = MenuProps['runs']['runs'][number];

const RUN: Run = { id: 'run-2', status: 'completed', label: '2 Nov 2026', completedAt: null };

function picker(
  runs: Run[],
  runPage: Partial<MenuProps['runs']['runPage']> = {},
): MenuProps['runs'] {
  return {
    runs,
    latestRun: runs[0],
    selectedRun: undefined,
    runPage: { canPrev: false, canNext: false, onPrev: vi.fn(), onNext: vi.fn(), ...runPage },
  };
}

function Row(props: MenuProps) {
  return <FilterBar filters={useVisibilityFilterMenu(props)} />;
}

function renderRow({
  view = 'insights',
  selectionMode,
  ...overrides
}: Partial<MenuProps> & { view?: VisibilityView; selectionMode: 'run' | 'range' }) {
  return render(
    <Row
      view={view}
      selectionMode={selectionMode}
      runs={picker([])}
      selectedRunId={null}
      onSelectMeasurement={vi.fn()}
      engine="all"
      onChangeEngine={vi.fn()}
      measuredEngines={null}
      promptOptions={[]}
      promptId={null}
      onChangePrompt={vi.fn()}
      range="90d"
      onSelectPeriod={vi.fn()}
      granularity="run"
      onChangeGranularity={vi.fn()}
      cohort="core"
      onChangeCohort={vi.fn()}
      {...overrides}
    />,
  );
}

function rowChips(): string[] {
  return screen
    .getAllByRole('button')
    .filter((button) => button.getAttribute('aria-haspopup') === 'menu')
    .map((button) => button.getAttribute('aria-label') ?? '')
    .filter((name) => !name.startsWith('All filters'));
}

async function filtersMenu(): Promise<string[]> {
  await userEvent.setup().click(screen.getByRole('button', { name: /^All filters/ }));
  return screen.getAllByRole('menuitem').map((item) => item.getAttribute('aria-label') ?? '');
}

const MARKETS: ProjectMarket[] = [
  {
    id: null,
    label: 'United States',
    country_code: 'US',
    language_code: 'en',
    is_default: true,
    created_at: null,
  },
  {
    id: '11111111-1111-4111-8111-111111111111',
    label: 'Germany',
    country_code: 'DE',
    language_code: 'de',
    is_default: false,
    created_at: null,
  },
];
const TOPICS = [{ id: 't1', name: 'Pricing' }];

describe('useVisibilityFilterMenu', () => {
  it('gives each filter its own chip while the row has room, and Filters only to two or more', async () => {
    const topics = { topics: TOPICS, onChangeTopic: vi.fn() };
    const markets = { markets: MARKETS, onChangeMarket: vi.fn() };
    const { unmount } = renderRow({ selectionMode: 'run', ...topics });
    expect(rowChips()).toEqual([
      'Measurement: Latest run',
      'Engines: All engines',
      'Prompts: Unbranded',
      'Topic: All topics',
    ]);
    expect(screen.queryByRole('button', { name: /^All filters/ })).toBeNull();
    unmount();

    const pooled = renderRow({ selectionMode: 'range', range: '30d', ...topics });
    expect(rowChips()).toEqual([
      'Measurement: Last 30 days',
      'Engines: All engines',
      'Prompts: Unbranded',
      'Topic: All topics',
      'Group by: Per run',
    ]);
    expect(screen.queryByRole('button', { name: /^All filters/ })).toBeNull();
    pooled.unmount();

    renderRow({ view: 'competitor', selectionMode: 'range', range: '30d', ...topics, ...markets });
    expect(rowChips()).toEqual([
      'Measurement: Last 30 days',
      'Engines: All engines',
      'Market: United States',
      'Prompts: Unbranded',
      'Topic: All topics',
      'Group by: Per run',
    ]);
    expect(screen.queryByRole('button', { name: /^All filters/ })).toBeNull();
  });

  it('draws a fifth filter left alone as its own chip rather than a one-entry Filters', () => {
    const markets = { markets: MARKETS, onChangeMarket: vi.fn() };
    const { unmount } = renderRow({
      selectionMode: 'run',
      ...markets,
      topics: TOPICS,
      topic: 't1',
      onChangeTopic: vi.fn(),
    });
    expect(rowChips()).toEqual([
      'Measurement: Latest run',
      'Engines: All engines',
      'Market: United States',
      'Prompts: Unbranded',
      'Topic: Pricing',
    ]);
    expect(screen.queryByRole('button', { name: /^All filters/ })).toBeNull();
    unmount();

    const perception = renderRow({
      view: 'perception',
      selectionMode: 'run',
      cohort: 'all',
      ...markets,
      topics: TOPICS,
      onChangeTopic: vi.fn(),
      onChangeOutcome: vi.fn(),
    });
    expect(rowChips()).toEqual([
      'Measurement: Latest run',
      'Engines: All engines',
      'Market: United States',
      'Prompts: All prompts',
    ]);
    expect(screen.queryByRole('button', { name: /^All filters/ })).toBeNull();
    perception.unmount();

    renderRow({
      view: 'competitors',
      selectionMode: 'run',
      cohort: 'all',
      ...markets,
      topics: TOPICS,
      onChangeTopic: vi.fn(),
    });
    expect(rowChips()).toEqual([
      'Measurement: Latest run',
      'Engines: All engines',
      'Market: United States',
      'Prompts: All prompts',
      'Topic: All topics',
    ]);
    expect(screen.queryByRole('button', { name: /^All filters/ })).toBeNull();
  });

  it('lists the prompt and answer outcome in All filters only where answers are shown', async () => {
    renderRow({
      view: 'query-fanout',
      selectionMode: 'run',
      promptOptions: [{ id: 'p1', label: 'Best CRM?' }],
      promptId: 'p1',
      onChangeOutcome: vi.fn(),
    });
    expect(screen.getByRole('button', { name: 'All filters (1)' })).toBeVisible();
    expect(screen.getByText('Latest run · Best CRM?')).toBeVisible();
    expect(await filtersMenu()).toEqual(['Prompt: Best CRM?', 'Prompt outcome: All prompts']);
  });

  it('names the latest run at the row’s end while the measurement shows only its icon', () => {
    const runs = picker([RUN]);
    const { unmount } = renderRow({ selectionMode: 'run', runs });
    expect(screen.getByText('Latest run · 2 Nov 2026')).toBeVisible();
    unmount();
    renderRow({ selectionMode: 'run', runs, selectedRunId: 'run-2' });
    expect(screen.queryByText(/Latest run ·/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Measurement: 2 Nov 2026' })).toBeVisible();
  });

  it('pools a period from the measurement chip, and picks a run by id', async () => {
    const user = userEvent.setup();
    const onSelectPeriod = vi.fn();
    const onSelectMeasurement = vi.fn();
    renderRow({
      selectionMode: 'run',
      runs: picker([RUN]),
      onSelectPeriod,
      onSelectMeasurement,
    });
    await chooseFilterOption(user, 'Measurement', 'Last 12 months');
    expect(onSelectPeriod.mock.calls).toEqual([['1y']]);
    await chooseFilterOption(user, 'Measurement', '2 Nov 2026');
    expect(onSelectMeasurement.mock.calls).toEqual([['run-2']]);
  });
});

describe('the measurement menu', () => {
  it('steps to older runs and stays open, with newer runs disabled on the first page', async () => {
    const user = userEvent.setup();
    const onNext = vi.fn();
    renderRow({ selectionMode: 'run', runs: picker([RUN], { canNext: true, onNext }) });
    await user.click(screen.getByRole('button', { name: /^Measurement/ }));
    expect(screen.getByRole('menuitem', { name: 'Newer runs' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );

    await user.click(screen.getByRole('menuitem', { name: 'Older runs' }));

    expect(onNext).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('menuitem', { name: 'Older runs' })).toBeVisible();
  });
});

describe('VisibilityActions', () => {
  it('links the metrics help to the FAQ and offers no export', () => {
    render(<VisibilityActions />);
    expect(screen.getByRole('link', { name: 'About these metrics' })).toHaveAttribute(
      'href',
      '/faq',
    );
    expect(screen.queryByRole('button', { name: /export/iu })).toBeNull();
  });
});

describe('the engine chip', () => {
  const marks = () =>
    screen.getByRole('button', { name: /^Engines/ }).querySelectorAll('[data-brand-mark]').length;

  it('draws one mark per measured engine brand, not the whole catalogue', () => {
    const first = renderRow({ selectionMode: 'run', measuredEngines: ['claude', 'gemini'] });
    expect(marks()).toBe(2);
    first.unmount();

    const twice = renderRow({
      selectionMode: 'run',
      measuredEngines: ['chatgpt', 'chatgpt_search', 'claude'],
    });
    expect(marks()).toBe(2);
    twice.unmount();

    for (const unread of [[], null, 'loading'] as const) {
      const row = renderRow({ selectionMode: 'run', measuredEngines: unread });
      expect(marks()).toBe(0);
      row.unmount();
    }
  });
});
