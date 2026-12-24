import { screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vite-plus/test';

import { mswServer } from '@/test/msw-server';
import { projectScope, renderWithProviders } from '@/test/render';
import { makeProject } from '@/test/fixtures/project';

import { MarketplacesScreen } from './marketplaces-screen';

const project = makeProject({});

function serve(merchants: { domain: string; answers: number; named: boolean }[]) {
  mswServer.use(
    http.get('/api/v1/projects/:id/commerce/marketplaces', () =>
      HttpResponse.json({
        window_days: 30,
        executions: 4,
        prompt_total: 22,
        top_rank: 10,
        prompts_in_top: 0,
        merchants,
        prompts: [],
      }),
    ),
    http.get('/api/v1/projects/:id/commerce/overview', () =>
      HttpResponse.json({
        window_days: 30,
        category: null,
        executions: 4,
        comparison: { status: 'no_baseline', previous_executions: 0 },
        slots: 0,
        brands: [],
        products: [],
        most_visible: [],
        least_visible: [],
        merchants: [],
        fanout: { answers: 0, answers_with_queries: 0, answers_without_search: 0, queries: [] },
        category_shelf: null,
        shopping: { carousel: 0, observed: 0, share: null },
        engines: [],
        trend: { days: [], brands: [] },
      }),
    ),
  );
}

function renderScreen() {
  return renderWithProviders(<MarketplacesScreen />, { projectSelection: projectScope(project) });
}

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => mswServer.resetHandlers());
afterAll(() => mswServer.close());

describe('MarketplacesScreen', () => {
  it('counts ranks only where an answer named a retailer, and never as zero without one', async () => {
    serve([{ domain: 'shop.example', answers: 3, named: false }]);
    const measured = renderScreen();
    expect(await screen.findByText('0 of 22')).toBeVisible();
    expect(screen.getByText('1 of 1')).toBeVisible();
    measured.unmount();

    serve([]);
    renderScreen();
    expect(await screen.findByText('No tracked retailer named')).toBeVisible();
    expect(screen.getAllByText('No retailer named')).toHaveLength(2);
    expect(screen.queryByText('0 of 22')).not.toBeInTheDocument();
  });
});
