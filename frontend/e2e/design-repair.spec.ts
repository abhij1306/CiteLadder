import { expect, test } from '@playwright/test';

import { FIXTURE_PROJECT, stubAuthedShell } from './helpers/app-fixture';

const DISCOVERY_ID = '33333333-3333-4333-8333-333333333333';

const catalog = {
  maximum_competitors: 5,
  industries: ['General', 'Education', 'Professional Services'],
  subindustries: { General: [], Education: [], 'Professional Services': [] },
};

const readyDiscovery = {
  id: DISCOVERY_ID,
  workspace_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  project_id: null,
  status: 'ready',
  progress: {
    phase: 'preparing_review',
    completed_steps: 3,
    total_steps: 4,
    pages_read: 1,
    competitors_found: 2,
  },
  input_data: {
    brand_name: 'Acme Academy',
    website_url: 'https://www.acme-academy.example/',
    industry: 'Education',
    subindustry: '',
    primary_market: 'IN',
    language_code: 'en',
  },
  profile: {
    description: 'A co-educational day cum boarding school in Springfield.',
    positioning: 'A day and boarding school for families in Springfield.',
    products_services: ['Education'],
    target_audience: 'Families',
    industry: 'Education',
    business_type: 'b2c',
    price_tier: 'unknown',
    field_confidence: {},
  },
  domains: ['acme-academy.example'],
  competitors: [
    {
      name: 'Northfield School',
      aliases: [],
      domains: ['northfield.example'],
    },
    {
      name: 'Riverside Girls School',
      aliases: [],
      domains: ['riverside-girls.example'],
    },
  ],
  warnings: [],
  error_code: '',
  created_at: '2026-08-09T00:00:00Z',
  updated_at: '2026-08-09T00:00:01Z',
};

test('onboarding advances through a prompt-free review with sequential progress', async ({
  page,
}) => {
  await stubAuthedShell(
    page,
    [
      ['**/api/v1/brand-discovery-catalog', catalog],
      ['**/api/v1/brand-discoveries', readyDiscovery],
      [`**/api/v1/brand-discoveries/${DISCOVERY_ID}`, readyDiscovery],
    ],
    [],
  );

  await page.goto('/onboarding');
  await expect(page.locator('[data-brand-canvas]')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Setup progress' })).toHaveText(/Step 1 of 3/u);
  await expect(page.getByRole('heading', { name: 'Add your brand' })).toBeVisible();

  await page.getByLabel(/^Brand name/).fill('Acme Academy');
  await page.getByLabel(/^Website/).fill('acme-academy.example');
  await page.getByRole('button', { name: 'Continue' }).click();
  const discoveryHeading = page.getByRole('heading', { name: 'Finding what to track' });
  await expect(discoveryHeading).toBeVisible();

  const progress = page.getByRole('progressbar', { name: /steps complete/ });
  await expect(progress).not.toHaveAttribute('aria-valuenow', '4');
  await expect(progress).toHaveAttribute('aria-valuenow', '4', { timeout: 4_000 });

  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByRole('heading', { name: 'Does this look right?' })).toBeVisible();
  await expect(page.getByText('Online Footprint & Peers')).toHaveCount(0);
  await expect(page.getByText('AI Discovered')).toHaveCount(0);
  await expect(page.getByText('acme-academy.example')).toBeVisible();
  await expect(page.getByText('Northfield School')).toBeVisible();
  await expect(page.getByText(/Starting Prompts/i)).toHaveCount(0);
});

test('first creation opens the project and keeps new projects available', async ({ page }) => {
  let created = false;
  await stubAuthedShell(
    page,
    [
      ['**/api/v1/brand-discovery-catalog', catalog],
      ['**/api/v1/brand-discoveries', readyDiscovery],
      [`**/api/v1/brand-discoveries/${DISCOVERY_ID}`, readyDiscovery],
      [`**/api/v1/projects/${FIXTURE_PROJECT.id}`, FIXTURE_PROJECT],
    ],
    [],
  );
  await page.route('**/api/v1/projects', (route) =>
    route.fulfill({ json: created ? [FIXTURE_PROJECT] : [] }),
  );
  await page.route(`**/api/v1/brand-discoveries/${DISCOVERY_ID}/complete`, (route) => {
    created = true;
    return route.fulfill({
      json: {
        discovery_id: DISCOVERY_ID,
        project_id: FIXTURE_PROJECT.id,
        warnings: [],
      },
    });
  });
  await page.goto('/projects');
  await page.getByLabel(/^Brand name/).fill('Acme Academy');
  await page.getByLabel(/^Website/).fill('acme-academy.example');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  await page.getByLabel(/describe what you sell/i).fill('boarding school');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(`/projects?project=${FIXTURE_PROJECT.id}`);
  await expect(page.getByRole('heading', { name: 'No projects yet' })).toHaveCount(0);

  for (let visit = 0; visit < 2; visit += 1) {
    await page.getByRole('button', { name: FIXTURE_PROJECT.brand_name, exact: true }).click();
    await page.getByRole('menuitem', { name: 'New project' }).click();
    await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
    await expect(page.getByLabel(/^Brand name/)).toHaveValue('');
    await page.getByRole('link', { name: 'Cancel', exact: true }).click();
    await expect(page).toHaveURL(`/projects?project=${FIXTURE_PROJECT.id}`);
  }
});

test('a tall product photo is shown whole, with a neutral edge', async ({ page }) => {
  const photo = 'https://shop.example/tall.svg';
  await page.route(photo, (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1500"/>',
    }),
  );
  const product = {
    holder_id: DISCOVERY_ID,
    kind: 'owned',
    name: 'Tall Lamp',
    brand: 'Acme',
    url: 'https://shop.example/products/lamp',
    category_ids: [],
    visibility: 0,
    appearances: 0,
    ordered_appearances: 0,
    win_rate: null,
    position: null,
    mentioned_price: { median: null, currency: 'USD', quoted: 0, other_currency: 0 },
    catalog_price: null,
    catalog_rating: null,
    rating: { median: null, reviews: null },
    merchants: [],
    feed: { gtin: false, brand: true, description_chars: 0, category_depth: 1, image_count: 1 },
    ai_revenue: null,
    merchant_issues: null,
    image_url: photo,
    summary: '',
    competing: { products: [], product_count: 0, brands: [], brand_count: 0 },
    fan_out: { top: null, total: 0, reported: 0 },
  };
  await stubAuthedShell(page, [
    [
      /\/commerce\/products\?/u,
      {
        window_days: 30,
        executions: 1,
        total: 1,
        revenue_currency: null,
        next_cursor: null,
        items: [product],
      },
    ],
  ]);
  await page.goto(`/products?project=${FIXTURE_PROJECT.id}`);

  const image = page.locator('[data-product-photo]');
  await expect(image).toBeVisible();
  const seen = await image.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const frame = node.parentElement!.getBoundingClientRect();
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = 'var(--color-image-edge)';
    const edge = getComputedStyle(probe).color;
    return {
      inside: box.bottom <= frame.bottom + 0.5 && box.right <= frame.right + 0.5,
      neutral: getComputedStyle(node).outlineColor === edge,
    };
  });
  expect(seen).toEqual({ inside: true, neutral: true });
});
