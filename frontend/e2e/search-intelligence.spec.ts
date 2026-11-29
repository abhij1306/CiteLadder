import { expect, test, type Page } from '@playwright/test';
import { FIXTURE_PROJECT, fixtureProjectPath, stubAuthedShell } from './helpers/app-fixture';
import type { SearchIntelligenceDataset } from '../lib/api/search-intelligence';

const id = (value: number) => `33333333-3333-4333-8333-${String(value).padStart(12, '0')}`;

async function chooseSaved(page: Page, label: string, option: string) {
  const name = new RegExp(`^${label}:`);
  const all = page.getByRole('button', { name: /^All filters/ });
  const chip = page.getByRole('button', { name });
  await expect(all.or(chip).first()).toBeVisible();
  if (await chip.isVisible()) {
    await chip.click();
  } else {
    await all.click();
    await page.getByRole('menuitem', { name }).click();
  }
  await page.getByRole('menuitemradio', { name: option }).click();
}
const target = {
  identity: 'primary',
  label: 'Acme Outdoor',
  registrable_domain: 'acme-outdoor.example',
  hostname: 'www.acme-outdoor.example',
  origin: 'https://www.acme-outdoor.example',
  source_kind: 'owned',
};
const competitor = {
  identity: id(20),
  label: 'Summit Gear',
  registrable_domain: 'summit-gear.example',
  hostname: 'summit-gear.example',
  origin: 'https://summit-gear.example',
  source_kind: 'competitor',
};
function dataset(
  value: number,
  kind: string,
  overrides: Partial<SearchIntelligenceDataset> = {},
): SearchIntelligenceDataset {
  return {
    id: id(value),
    run_id: id(10),
    dataset_kind: kind,
    target_domain: target.registrable_domain,
    target_hostname: target.hostname,
    target_origin: target.origin,
    comparison_origin: '',
    location_code: 2840,
    language_code: 'en',
    status: 'published',
    coverage: 'empty',
    requested_rows: 100,
    raw_rows_received: 0,
    unique_rows_saved: 0,
    provider_total: null,
    truncated: false,
    summary: {},
    collection_started_at: null,
    collection_ended_at: null,
    published_at: '2026-09-20T14:07:59Z',
    ...overrides,
    research_scope: overrides.research_scope ?? 'exact_host',
    acquisition: overrides.acquisition ?? {},
  };
}
const datasets = [
  dataset(1, 'footprint', {
    summary: {
      organic_keywords: 4233,
      estimated_monthly_traffic: '8632.703566448763',
      top_10_keywords: 318,
    },
  }),
  dataset(2, 'ranking_keywords', {
    unique_rows_saved: 100,
    provider_total: 4233,
    coverage: 'complete',
  }),
  dataset(3, 'shared_keywords', { comparison_origin: competitor.origin }),
  dataset(4, 'missing_keywords', { comparison_origin: competitor.origin }),
  dataset(5, 'referring_domains', { location_code: null, language_code: '', provider_total: 0 }),
  dataset(6, 'backlink_summary', { location_code: null, language_code: '' }),
  dataset(7, 'organic_pages', {
    research_scope: 'domain_subdomains',
    unique_rows_saved: 1,
    provider_total: 200,
    coverage: 'complete',
  }),
  dataset(8, 'backlinks', {
    research_scope: 'domain_subdomains',
    location_code: null,
    language_code: '',
    unique_rows_saved: 1,
    provider_total: 800,
    coverage: 'complete',
  }),
  dataset(9, 'backlink_history', {
    research_scope: 'domain_subdomains',
    location_code: null,
    language_code: '',
    unique_rows_saved: 2,
    coverage: 'complete',
  }),
  dataset(10, 'backlink_summary', {
    research_scope: 'domain_subdomains',
    location_code: null,
    language_code: '',
    summary: { backlinks: 3000, referring_domains: 400, referring_main_domains: 250, rank: 60 },
  }),
  dataset(11, 'footprint', { location_code: 2036 }),
];
const rows = Array.from({ length: 10 }, (_, index) => ({
  id: id(100 + index),
  dataset_id: id(2),
  call_id: id(30),
  row_kind: 'ranking_keywords',
  keyword: `Family outfits ${index + 1}`,
  domain: '',
  url: `${target.origin}/family-christmas`,
  search_volume: 3600,
  difficulty: 24,
  intent: 'commercial',
  rank_group: 38,
  owned_rank_group: null,
  etv: '7.55999994',
  backlinks: null,
  referring_main_domains: null,
  dataforseo_rank: null,
  auxiliary: {},
}));

for (const viewport of [
  { width: 1440, height: 1000 },
  { width: 390, height: 844 },
]) {
  test(`saved search results remain readable and do not trigger acquisition at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const project = {
      ...FIXTURE_PROJECT,
      name: target.label,
      website_url: target.origin,
      country_code: 'AU',
    };
    const base = `**/api/v1/projects/${project.id}/search-intelligence`;
    await stubAuthedShell(
      page,
      [
        [
          base,
          {
            connected: true,
            connection_id: id(50),
            owned_targets: [target],
            competitors: [competitor],
            preferences: {
              owned_target_id: 'primary',
              competitor_ids: [],
              location_code: 2036,
              language_code: 'en',
              reuse_recent: true,
              depths: {},
            },
            latest_run: null,
            datasets,
            backlink_figures: [
              {
                target_origin: target.origin,
                target_hostname: target.hostname,
                research_scope: 'domain_subdomains',
                backlinks: { value: 3000, dataset_id: id(10), as_of: null },
                referring_domains: { value: 400, dataset_id: id(10), as_of: null },
                referring_main_domains: { value: 250, dataset_id: id(10), as_of: null },
                rank: { value: 60, dataset_id: id(10), as_of: null },
              },
            ],
            markets: [
              { country_code: 'US', location_code: 2840 },
              { country_code: 'AU', location_code: 2036 },
            ],
            max_depth: 1_000_000,
          },
        ],
      ],
      [project],
    );
    await page.route(`${base}/datasets/*/rows*`, (route) => {
      const saved = datasets.find((item) => route.request().url().includes(item.id));
      const details = newDatasetRows(saved);
      return route.fulfill({
        json: { dataset: saved, rows: saved?.id === id(2) ? rows : details, next_cursor: null },
      });
    });
    const writes: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/search-intelligence'))
        writes.push(request.url());
    });
    await page.goto(fixtureProjectPath('/search-intelligence?tab=overview'));
    await expect(page.getByText('8,633', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      viewport.width,
    );
    await page.getByRole('tab', { name: 'Keywords', exact: true }).click();
    await expect(page.getByRole('cell', { name: '8', exact: true }).first()).toBeVisible();
    await chooseSaved(page, 'Saved market', 'Australia · en');
    await chooseSaved(page, 'Saved scope', 'Domain + subdomains');
    await expect(page.getByRole('radio', { name: 'Top pages', exact: true })).toBeVisible();
    await chooseSaved(page, 'Saved scope', 'Exact host');
    await chooseSaved(page, 'Saved market', 'United States · en');
    await page.getByRole('tab', { name: 'Overview', exact: true }).click();
    await expect(page.getByRole('cell', { name: 'Summit Gear summit-gear.example' })).toBeVisible();
    await page
      .getByRole('button', { name: 'No results Keywords you both rank for: Summit Gear' })
      .click();
    await expect(
      page.getByText('The provider returned no data for this saved scope.'),
    ).toBeVisible();
    await expect(page.getByRole('radio', { name: 'Shared keywords', exact: true })).toBeChecked();
    await page.getByRole('tab', { name: 'Backlinks', exact: true }).click();
    await page.getByRole('radio', { name: 'Referring domains', exact: true }).click();
    await expect(
      page.getByText('The provider returned no data for this saved scope.'),
    ).toBeVisible();
    await chooseSaved(page, 'Saved scope', 'Domain + subdomains');
    await page.getByRole('radio', { name: 'Backlinks', exact: true }).click();
    await expect(page.getByText('https://publisher.test/story', { exact: true })).toBeVisible();
    await expect(page.getByText('400', { exact: true })).toBeVisible();
    await expect(page.getByText('250', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Backlink history' })).toBeVisible();
    await page.getByRole('tab', { name: 'Keywords', exact: true }).click();
    await page.getByRole('radio', { name: 'Top pages', exact: true }).click();
    await expect(page.getByRole('cell', { name: '22', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      viewport.width,
    );
    const start = page.getByRole('button', { name: 'New analysis' });
    const more = page.getByRole('button', { name: 'More' });
    await expect(start.or(more).first()).toBeVisible();
    if (await start.isVisible()) {
      await start.click();
    } else {
      await more.click();
      await page.getByRole('menuitem', { name: 'New analysis' }).click();
    }
    await expect(page.getByRole('combobox', { name: 'Market' })).toHaveText('Australia');
    expect(writes).toEqual([]);
  });
}

function newDatasetRows(saved: SearchIntelligenceDataset | undefined) {
  if (!saved) return [];
  const common = { ...rows[0], dataset_id: saved.id, row_kind: saved.dataset_kind };
  if (saved.dataset_kind === 'organic_pages')
    return [{ ...common, url: 'https://shop.acme-outdoor.example/family', organic_keywords: 22 }];
  if (saved.dataset_kind === 'backlinks')
    return [
      {
        ...common,
        url_from: 'https://publisher.test/story',
        anchor: 'Family collection',
        dofollow: true,
        dataforseo_rank: 55,
      },
    ];
  if (saved.dataset_kind === 'backlink_history')
    return [
      {
        ...common,
        id: id(90),
        backlinks: 1000,
        auxiliary: { date: '2026-02-30 00:00:00 +00:00' },
      },
      {
        ...common,
        id: id(91),
        backlinks: 2000,
        auxiliary: { date: '2026-06-30 00:00:00 +00:00', new_backlinks: 200, lost_backlinks: 50 },
      },
      {
        ...common,
        id: id(92),
        backlinks: 3000,
        auxiliary: { date: '2026-08-31 00:00:00 +00:00', new_backlinks: 300, lost_backlinks: 100 },
      },
    ];
  return [];
}
