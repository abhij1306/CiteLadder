import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { screen } from '@testing-library/react';
import { useQuery } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';

import { mswServer } from '@/test/msw-server';
import { makeProject } from '@/test/fixtures/project';
import { renderWithProviders } from '@/test/render';
import { commerceQueries } from '@/lib/api/commerce';
import type { BuyerPrompt } from '@citeladder/contracts/commerce-suite';

import { GenerateShoppingPrompts } from './generate-shopping-prompts';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const SHOES = '22222222-2222-4222-8222-222222222222';
const SOCKS = '33333333-3333-4333-8333-333333333333';
const route = { projectSelection: { activeProject: makeProject({ id: PROJECT_ID }) } };

const prompt = (n: number, category: string, enabled: boolean): BuyerPrompt => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  prompt_set_id: '44444444-4444-4444-8444-444444444444',
  target: { kind: 'category', id: category },
  text: `prompt ${n}`,
  branded: false,
  buyer_stage: 'decision',
  context: 'Runner',
  enabled,
  approved_at: null,
});

function Harness() {
  const scope = { workspaceId: null, projectId: PROJECT_ID };
  const catalog = useQuery(commerceQueries.catalog(scope));
  const buyerPrompts = useQuery(commerceQueries.buyerPrompts(scope));
  return (
    <>
      <GenerateShoppingPrompts
        projectId={PROJECT_ID}
        catalog={catalog}
        buyerPrompts={buyerPrompts}
      />
      {buyerPrompts.isError ? <p>Read failed</p> : null}
    </>
  );
}

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
beforeEach(() =>
  window.history.replaceState(null, '', `/products?project=${PROJECT_ID}&generate=shopping`),
);
afterEach(() => {
  mswServer.resetHandlers();
  window.history.replaceState(null, '', '/');
});
afterAll(() => mswServer.close());

const CATALOG = {
  products: [],
  product_total: 3,
  archived_total: 0,
  categories: [
    { id: SHOES, name: 'Shoes', parent_id: null, product_count: 2 },
    { id: SOCKS, name: 'Socks', parent_id: null, product_count: 1 },
  ],
  projection: { applicability: 'applicable', in_flight: 0, failed: 0 },
};

describe('GenerateShoppingPrompts', () => {
  it('keeps the matrix closed while its prompts cannot be read', async () => {
    mswServer.use(
      http.get(`/api/v1/projects/${PROJECT_ID}/commerce/catalog`, () => HttpResponse.json(CATALOG)),
      http.get(`/api/v1/projects/${PROJECT_ID}/commerce/buyer-prompts`, () =>
        HttpResponse.json({ error: { message: 'Prompts are down' } }, { status: 404 }),
      ),
    );
    renderWithProviders(<Harness />, route);

    expect(await screen.findByText('Read failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add prompts' })).toBeDisabled();
    expect(screen.queryByRole('combobox', { name: 'Category' })).not.toBeInTheDocument();
  });

  it("launches the picked category's approved prompts", async () => {
    mswServer.use(
      http.get(`/api/v1/projects/${PROJECT_ID}/commerce/catalog`, () => HttpResponse.json(CATALOG)),
      http.get(`/api/v1/projects/${PROJECT_ID}/commerce/buyer-prompts`, () =>
        HttpResponse.json([
          prompt(1, SHOES, true),
          prompt(2, SHOES, true),
          prompt(3, SOCKS, true),
          prompt(4, SOCKS, false),
        ]),
      ),
    );
    renderWithProviders(<Harness />, route);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('combobox', { name: 'Category' }));
    await user.click(screen.getByRole('option', { name: /^Socks/ }));
    expect(screen.getByText('prompt 4')).toBeVisible();
    expect(screen.queryByText('prompt 1')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Review and launch' }));
    expect(await screen.findByText('1 approved prompt for Socks')).toBeVisible();
  });
});
