import { expect, test, type Page } from '@playwright/test';
import {
  auditPageBody,
  FIXTURE_PROJECT,
  fixtureProjectPath,
  stubAuthedShell,
} from './helpers/app-fixture';

const PROJECT_ID = FIXTURE_PROJECT.id;
const WORKSPACE_ID = FIXTURE_PROJECT.workspace_id;
const AUDIT_ID = '44444444-4444-4444-8444-444444444444';
const EXEC_ID = '77777777-7777-4777-8777-777777777777';
const ANALYSIS_ID = '88888888-8888-4888-8888-888888888888';

const audit = {
  id: AUDIT_ID,
  workspace_id: WORKSPACE_ID,
  project_id: PROJECT_ID,
  status: 'completed',
  cancelable: false,
  benchmark_mode: 'consumer_like',
  repetitions: 3,
  random_seed: '7',
  requested_count: 3,
  completed_count: 3,
  failed_count: 0,
  error_message: '',
  engine_snapshots: [],
  market: { id: null, country_code: 'US', language_code: 'en' },
  launch_id: null,
  not_applicable_engines: [],
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  started_at: '2026-01-01T00:00:05Z',
  completed_at: '2026-01-01T00:10:00Z',
};

const execution = {
  id: EXEC_ID,
  prompt_index: 0,
  logical_engine: 'gemini',
  transport_provider: 'google',
  status: 'succeeded',
  prompt_text: 'Which CRM is best for a growing team?',
  error_code: '',
  latency_ms: 900,
  repetition: 1,
};

const evidence = {
  id: EXEC_ID,
  analysis_id: ANALYSIS_ID,
  audit_id: AUDIT_ID,
  task_id: EXEC_ID,
  artifact_id: null,
  analyzer_version: 'v1',
  scoring_rule_version: 'v1',
  logical_engine: 'gemini',
  transport_provider: 'google',
  transport_model: 'gemini-flash-latest',
  retrieval_enabled: true,
  prompt_index: 0,
  repetition: 1,
  prompt_class: 'unbranded',
  cohort: 'core',
  answer_text: 'Acme is a leading CRM.',
  search_surface_outcome: '',
  brand_mentioned: true,
  brand_first_offset: 0,
  owned_domain_cited: true,
  owned_citation_count: 1,
  unintended_domain_cited: false,
  citation_count: 1,
  search_used: true,
  search: 'used',
  search_query_count: 1,
  named: [{ name: 'Acme', kind: 'brand', offset: 0, position: 1 }],
  perception: [],
  claims: [],
  ads: { applicability: 'not_applicable', parser_version: null, items: [] },
  avg_position: null,
  first_named: { kind: 'brand', name: 'Acme', logo_url: null, website_url: null },
  answer_formats: { kind: 'not_applicable' },
  score: { visibility: 1 },
  citations: [
    {
      ordinal: 1,
      url: 'https://acme.example/a',
      title: 'Acme docs',
      domain: 'acme.example',
      classification: 'owned',
      is_owned: true,
      is_unintended: false,
      matched_competitor: null,
    },
  ],
  competitors_mentioned: [],
  created_at: '2026-01-01T00:00:00Z',
};

async function stubRun(page: Page) {
  await stubAuthedShell(page);
  await page.route(/\/api\/v1\/audits(\?.*)?$/, (route) =>
    route.fulfill({ json: auditPageBody([audit]) }),
  );
  await page.route(`**/api/v1/audits/${AUDIT_ID}`, (route) => route.fulfill({ json: audit }));
  await page.route(`**/api/v1/audits/${AUDIT_ID}/executions`, (route) =>
    route.fulfill({ json: [execution] }),
  );
  await page.route(`**/api/v1/executions/${EXEC_ID}`, (route) => route.fulfill({ json: evidence }));
}

test('shell → open run → open execution evidence', async ({ page }) => {
  await stubRun(page);
  await page.goto(fixtureProjectPath('/runs'));

  await expect(page.getByRole('heading', { level: 1, name: 'Runs' })).toBeVisible();
  await page
    .getByRole('table')
    .getByRole('link', { name: /^Jan 1, 2026.* · Brand audit$/u })
    .click();

  await expect(page).toHaveURL(fixtureProjectPath(`/runs/${AUDIT_ID}`));
  await expect(page.getByText('Executions')).toBeVisible();
  await page.getByRole('button', { name: 'Evidence' }).first().click();

  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/is a leading CRM\./u)).toBeVisible();
  await expect(dialog.locator('[data-brand-chip="Acme"]')).toContainText('Acme');
  await expect(dialog.getByText('Acme docs')).toBeVisible();
});

test('at 390px an answer keeps Close in the top corner', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
  await stubRun(page);
  await page.goto(fixtureProjectPath(`/runs/${AUDIT_ID}`));
  await page.getByRole('button', { name: 'Evidence' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/is a leading CRM\./u)).toBeVisible();

  const frame = await dialog.boundingBox();
  const close = await dialog.getByRole('button', { name: 'Close dialog' }).boundingBox();
  if (!frame || !close) throw new Error('the dialog and its Close button are drawn');
  expect(close.y - frame.y).toBeLessThan(44);
  expect(frame.x + frame.width - (close.x + close.width)).toBeLessThan(44);
});

test('a status tab picked while the page is scrolled stays where it was clicked', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 700 });
  await stubAuthedShell(page);
  const runs = Array.from({ length: 24 }, (_, index) => ({
    ...audit,
    id: `44444444-4444-4444-8444-${String(index).padStart(12, '0')}`,
  }));
  const failed = { ...audit, id: EXEC_ID, status: 'failed' };
  await page.route(/\/api\/v1\/audits(\?.*)?$/, (route) => {
    const narrowed = route.request().url().includes('status=failed');
    const body = auditPageBody([...runs, failed]);
    return route.fulfill({ json: narrowed ? { ...body, items: [failed], total: 1 } : body });
  });
  await page.goto(fixtureProjectPath('/runs'));
  const rows = page.getByRole('table').getByRole('link');
  await expect(rows).toHaveCount(25);
  const main = page.getByRole('main');
  await main.hover();
  await page.mouse.wheel(0, 300);
  await expect.poll(() => main.evaluate((node) => node.scrollTop)).toBeGreaterThan(200);

  const tab = page.getByRole('tab', { name: /^Failed/u });
  const clicked = await tab.boundingBox();
  await tab.click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toBeInViewport();
  expect(await tab.boundingBox()).toEqual(clicked);
});
