import { expect, test, type Page, type Request } from '@playwright/test';
import {
  auditPageBody,
  FIXTURE_PROJECT,
  fixtureProjectPath,
  stubAuthedShell,
} from './helpers/app-fixture';

/**
 * Visibility workspace e2e.
 *
 * All backend calls are stubbed at the network layer so the spec runs without a
 * live backend (mirrors `runs.spec.ts`). It asserts the tab IA — Trends,
 * Sources, Perception, Query fanouts (no Overview / Topics) — the WAI-ARIA tablist (pointer + keyboard navigation, one panel at
 * a time, `?tab=` URL sync), shared-filter persistence across tabs, the evidence
 * populated / empty / error states, the three query-fanout states, and a
 * narrow-viewport (mobile) layout check.
 *
 * The app calls only relative `/api/v1` paths (Next rewrites proxy them), so the
 * spec asserts every `/api/` request the browser issues is same-origin with the
 * page's baseURL — no cross-origin backend URL.
 */
const WORKSPACE_ID = FIXTURE_PROJECT.workspace_id;
const PROJECT_ID = FIXTURE_PROJECT.id;
const AUDIT_LATEST = '22222222-2222-4222-8222-222222222222';
const AUDIT_EARLIER = '22222222-2222-4222-8222-222222222221';
const ANALYSIS_A = '44444444-4444-4444-8444-444444444444';
const ANALYSIS_B = '55555555-5555-4555-8555-555555555555';
const ANALYSIS_C = '66666666-6666-4666-8666-666666666666';
const PROMPT_A = '77777777-7777-4777-8777-777777777777';
const SNAP_A = '88888888-8888-4888-8888-888888888888';
const TASK_A = '99999999-9999-4999-8999-999999999999';
const ARTIFACT_A = 'abababab-abab-4bab-8bab-abababababab';

const audit = {
  id: AUDIT_LATEST,
  workspace_id: WORKSPACE_ID,
  project_id: PROJECT_ID,
  status: 'completed',
  cancelable: false,
  benchmark_mode: 'consumer_like',
  repetitions: 2,
  random_seed: '1',
  requested_count: 6,
  completed_count: 6,
  failed_count: 0,
  error_message: '',
  engine_snapshots: [],
  market: { id: null, country_code: 'US', language_code: 'en' },
  launch_id: null,
  not_applicable_engines: [],
  created_at: '2026-07-15T00:00:00Z',
  updated_at: '2026-07-15T00:00:00Z',
  started_at: '2026-07-15T00:00:00Z',
  completed_at: '2026-07-15T00:00:00Z',
};

function visibility(score: number) {
  return {
    project_id: PROJECT_ID,
    audit_id: AUDIT_LATEST,
    audit_status: 'completed',
    analyzer_version: 'v1',
    scoring_rule_version: 'v1',
    total_completed: 6,
    total_failed: 0,
    visibility_score: score,
    visibility_rate: 4 / 6,
    owned_citation_rate: 2 / 6,
    counts: {
      state: 'measured',
      responses: 6,
      brand_responses: 4,
      owned_citation_responses: 2,
      entity_presences: 6,
      expected: 6,
      failed: 0,
      not_run: 0,
    },
    model_provenance: [],
    rankings: [
      {
        name: 'Acme',
        is_brand: true,
        mention_rate: score / 100,
        citation_rate: 0.3,
        share_of_voice: 0.6,
        mention_count: 4,
        avg_position: null,
      },
      {
        name: 'Globex',
        gap_count: 2,
        is_brand: false,
        mention_rate: 0.3,
        citation_rate: 0.1,
        share_of_voice: 0.4,
        mention_count: 2,
        avg_position: null,
      },
    ],
    per_engine: [
      {
        logical_engine: 'gemini',
        total_completed: 3,
        brand_mention_rate: 0.6,
        owned_citation_rate: 0.3,
        search_use_rate: 0.5,
        visibility_score: 60,
      },
      {
        logical_engine: 'claude',
        total_completed: 3,
        brand_mention_rate: 0.7,
        owned_citation_rate: 0.4,
        search_use_rate: 0.6,
        visibility_score: 70,
      },
    ],
    avg_position: null,
    created_at: '2026-07-15T00:00:00Z',
  };
}

function trendPoint(auditId: string, completedAt: string, score: number | null) {
  return {
    audit_id: auditId,
    completed_at: completedAt,
    logical_engine: null,
    visibility_score: score,
    brand_mention_rate: 0.5,
    owned_citation_rate: 0.3,
    sov: { response: 0.4, mention: 0.5 },
    rankings: [
      {
        name: 'Acme',
        is_brand: true,
        mention_rate: 0.5,
        citation_rate: 0.3,
        share_of_voice: 0.6,
        mention_count: 4,
        avg_position: null,
      },
    ],
    avg_position: null,
    source_snapshot_ids: [auditId],
    comparison_key: 'same-panel',
    analyzer_versions: ['v1'],
    scoring_rule_versions: ['v1'],
    spans_version_boundary: false,
  };
}

function citation(ordinal: number) {
  return {
    ordinal,
    url: 'https://acme.com/blog',
    title: 'Acme Blog',
    domain: 'acme.com',
    classification: 'owned',
    is_owned: true,
    is_unintended: false,
    matched_competitor: null,
  };
}

function evidenceItem(overrides: Record<string, unknown> = {}) {
  return {
    audit_id: AUDIT_LATEST,
    task_id: TASK_A,
    analysis_id: ANALYSIS_A,
    artifact_id: ARTIFACT_A,
    prompt_snapshot_id: SNAP_A,
    prompt_id: PROMPT_A,
    prompt_index: 3,
    prompt_text: 'Best affordable clothing stores in Australia?',
    repetition: 1,
    completed_at: '2026-07-15T14:32:00Z',
    logical_engine: 'chatgpt',
    transport_provider: 'openai',
    transport_model: 'gpt-5.4',
    retrieval_enabled: true,
    search_used: true,
    search_query_count: 2,
    query_text_available: true,
    state: 'queries_available',
    search_events: [
      {
        sequence: 0,
        query: 'affordable family clothing Australia 2026',
        call_id: 'c1',
        call_sequence: 0,
        query_sequence: 0,
      },
      {
        sequence: 1,
        query: 'best budget clothing shops families',
        call_id: 'c1',
        call_sequence: 0,
        query_sequence: 1,
      },
    ],
    event_source: 'raw_artifact',
    mentions: [
      {
        kind: 'brand',
        name: 'Acme',
        logo_url: null,
        website_url: 'https://acme.example',
        first_offset: 12,
        artifact_id: null,
        analyzer_version: 'v1',
      },
      {
        kind: 'competitor',
        name: 'Globex',
        logo_url: null,
        website_url: 'https://globex.example',
        first_offset: null,
        artifact_id: null,
        analyzer_version: 'v1',
      },
    ],
    citations: [citation(1)],
    ...overrides,
  };
}

function fanoutStatesResponse() {
  return {
    items: [
      evidenceItem(),
      evidenceItem({
        analysis_id: ANALYSIS_B,
        logical_engine: 'claude',
        transport_model: 'claude-sonnet-4-6',
        state: 'count_only',
        query_text_available: false,
        search_query_count: 1,
        search_events: [],
        event_source: 'audit_task',
        artifact_id: null,
        mentions: [],
        citations: [],
      }),
      evidenceItem({
        analysis_id: ANALYSIS_C,
        prompt_index: 2,
        logical_engine: 'gemini',
        transport_model: 'gemini-flash-latest',
        state: 'no_search',
        search_used: false,
        search_query_count: 0,
        query_text_available: false,
        search_events: [],
        event_source: 'none',
        mentions: [],
        citations: [],
      }),
    ],
    truncated: false,
  };
}

function pendingPerception() {
  const score = {
    positive: 0,
    neutral: 0,
    negative: 0,
    mixed: 0,
    classified: 0,
    positive_share: null,
    negative_share: null,
    net_sentiment: null,
  };
  const coverage = {
    mentions: 2,
    classified: 0,
    pending: 2,
    not_assessable: 0,
    low_confidence: 0,
    unavailable: [],
  };
  return {
    state: 'pending',
    reason: null,
    source_audit_ids: [AUDIT_LATEST],
    brand: {
      name: 'Acme',
      is_brand: true,
      logo_url: null,
      website_url: null,
      score,
      coverage,
      theme_mentions: [],
      categories: [],
    },
    coverage,
    entities: [],
    engines: [],
    topics: [],
    prompts: [],
    themes: [],
    negative_quotes: [],
    drivers: [],
    recommended: {
      mentioned: 2,
      recommended: 0,
      recommended_against: 0,
      rate: 0,
      limitation: 'English phrasing only.',
    },
    trend: [],
  };
}

function noChatGptAds() {
  const presence = { answers: 0, answers_with_ads: 0, rate: null };
  return {
    state: 'no_answers',
    source_audit_ids: [AUDIT_LATEST],
    parser_versions: [],
    metrics_version: 'ads-metrics-1',
    presence,
    engines: [{ engine: 'gemini', applicability: 'not_applicable', answers: 6, presence: null }],
    brand: { appearances: 0, share: null, best_rank: null },
    advertisers_seen: 0,
    advertisers: [],
    creatives: { items: [], total: 0, next_cursor: null },
    prompts: [],
    topics: [],
    runs: [],
  };
}

type RouteBodies = {
  visibility?: unknown;
  visibilityStatus?: number;
  trends?: unknown;
  trendsStatus?: number;
  evidence?: unknown;
  evidenceStatus?: number;
  perception?: unknown;
};

async function setup(page: Page, bodies: RouteBodies = {}) {
  const requests: Request[] = [];
  const evidenceUrls: URL[] = [];
  page.on('request', (request) => requests.push(request));

  await stubAuthedShell(page);
  await page.route('**/api/v1/audits**', (route) =>
    route.fulfill({
      json: auditPageBody([
        audit,
        { ...audit, id: AUDIT_EARLIER, completed_at: '2026-07-08T00:00:00Z' },
      ]),
    }),
  );

  await page.route(/\/api\/v1\/projects\/[^/]+\/visibility(\?.*)?$/, (route) =>
    route.fulfill(
      bodies.visibilityStatus
        ? { status: bodies.visibilityStatus, json: { error: { message: 'boom' } } }
        : {
            json: bodies.visibility ?? {
              ...visibility(67),
              audit_id: new URL(route.request().url()).searchParams.get('audit_id') ?? AUDIT_LATEST,
            },
          },
    ),
  );
  await page.route(/\/api\/v1\/projects\/[^/]+\/visibility\/perception(\?.*)?$/, (route) =>
    route.fulfill({ json: bodies.perception ?? pendingPerception() }),
  );
  await page.route(/\/api\/v1\/projects\/[^/]+\/visibility\/ads(\?.*)?$/, (route) =>
    route.fulfill({ json: noChatGptAds() }),
  );
  await page.route(/\/api\/v1\/projects\/[^/]+\/visibility\/trends(\?.*)?$/, (route) =>
    route.fulfill(
      bodies.trendsStatus
        ? { status: bodies.trendsStatus, json: { error: { message: 'boom' } } }
        : {
            json: bodies.trends ?? [
              trendPoint(AUDIT_EARLIER, '2026-07-08T00:00:00Z', 54),
              trendPoint(AUDIT_LATEST, '2026-07-15T00:00:00Z', 67),
            ],
          },
    ),
  );
  await page.route(/\/api\/v1\/projects\/[^/]+\/visibility\/evidence(\?.*)?$/, (route) => {
    evidenceUrls.push(new URL(route.request().url()));
    return route.fulfill(
      bodies.evidenceStatus
        ? { status: bodies.evidenceStatus, json: { error: { message: 'boom' } } }
        : {
            json: bodies.evidence ?? {
              items: [evidenceItem()],
              truncated: false,
            },
          },
    );
  });

  await page.route(/\/api\/v1\/projects\/[^/]+\/visibility\/sources(\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        items: [],
        total: 0,
        responses: 6,
        prompts: 2,
        next_cursor: null,
        as_of: '2026-07-15T00:00:00Z',
        comparison_status: 'no_baseline',
      },
    }),
  );
  await page.route(/\/api\/v1\/projects\/[^/]+\/visibility\/fanout(\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        items: [],
        answers: [],
        total_answers: 0,
        event_count: 2,
        distinct_queries: 2,
        coverage: { queries_available: 1 },
        next_cursor: null,
        compared: false,
      },
    }),
  );
  await page.route(/\/api\/v1\/projects\/[^/]+\/visibility\/prompts(\?.*)?$/, (route) =>
    route.fulfill({ json: [] }),
  );
  return { requests, evidenceUrls };
}

function assertSameOriginApi(requests: Request[], baseURL: string) {
  const origin = new URL(baseURL).origin;
  const apiRequests = requests.filter((r) => new URL(r.url()).pathname.includes('/api/'));
  expect(apiRequests.length).toBeGreaterThan(0);
  for (const request of apiRequests) {
    expect(new URL(request.url()).origin).toBe(origin);
  }
}

test('pointer navigation switches panels and syncs ?tab=', async ({ page, baseURL }) => {
  const { requests, evidenceUrls } = await setup(page, {
    evidence: fanoutStatesResponse(),
  });
  await page.goto(fixtureProjectPath('/visibility'));

  await expect(page.getByRole('tab', { name: 'Domains', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.getByRole('tab', { name: 'URLs', exact: true }).click();
  await expect(page).toHaveURL(/[?&]tab=urls/);
  await expect(page.getByRole('searchbox', { name: 'Search URLs' })).toBeVisible();
  await expect(page.getByRole('tabpanel')).toHaveCount(1);

  await page.getByRole('tab', { name: 'Ads', exact: true }).click();
  await expect(page).toHaveURL(/[?&]tab=ads/);
  await expect(page.getByRole('heading', { name: 'No ChatGPT Search answers' })).toBeVisible();
  await expect(page.getByText('Gemini API: Not applicable')).toBeVisible();
  await expect(page.getByRole('tabpanel')).toHaveCount(1);

  await page.getByRole('tab', { name: 'Query fan-outs' }).click();
  await expect(page).toHaveURL(/[?&]tab=query-fanout/);
  await expect(page.getByText('affordable family clothing Australia 2026')).toBeVisible();
  await expect(page.getByRole('tabpanel')).toHaveCount(1);

  expect(evidenceUrls.length).toBeGreaterThan(0);
  assertSameOriginApi(requests, baseURL!);
});

test('Perception reads the selected measurement and names a read still classifying', async ({
  page,
}) => {
  await setup(page);
  await page.goto(fixtureProjectPath('/perception'));
  await expect(page.getByRole('tab', { name: 'Brand', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByRole('heading', { name: 'Classifying answers…' })).toBeVisible();
});

test('mobile viewport keeps the visibility tabs and one active panel usable', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 720 });
  await setup(page);
  await page.goto(fixtureProjectPath('/visibility'));

  const tablist = page.getByRole('tablist', { name: 'Visibility views' });
  await expect(tablist).toBeVisible();
  const selectedTab = tablist.getByRole('tab', { selected: true });
  await expect(selectedTab).toBeVisible();

  await expect(tablist.getByRole('tab')).toHaveCount(5);

  await expect(page.getByRole('tabpanel')).toHaveCount(1);

  await page.getByRole('button', { name: 'Engines: All engines' }).click();
  const gemini = page.getByRole('menuitemradio', { name: 'Gemini API', exact: true });
  await expect(gemini).toBeInViewport({ ratio: 1 });
  await gemini.click();
  await expect(page).toHaveURL(/[?&]engine=gemini/);
  await expect(page.locator('[data-filter-bar]').first()).toContainText('Gemini API');
});

test('at 390px the Insights filters keep their height from the first paint to the loaded run', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  let answer = () => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route('**/api/v1/audits**', async (route) => {
    await answered;
    await route.fallback();
  });
  await page.goto(fixtureProjectPath('/insights'));
  const bar = page.locator('main [data-filter-bar]');
  await expect(bar).toContainText('Latest run');
  const before = await bar.boundingBox();
  answer();
  await expect(bar).toContainText(/Latest run · .*2026/);
  expect(await bar.boundingBox()).toEqual(before);
});

test('on a phone the keyboard brings a half-shown Clear fully into sight', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  await page.goto(fixtureProjectPath('/insights'));
  const row = page.locator('main [data-filter-chips]');
  await row.getByRole('button', { name: /^Measurement:/ }).click();
  await page.getByRole('menuitemradio', { name: 'Last 90 days' }).click();
  await expect(row).toContainText('Per run');
  const clear = row.getByRole('button', { name: 'Clear' });
  const box = await clear.boundingBox();
  if (!box) throw new Error('a set filter shows Clear');
  await page.setViewportSize({ width: Math.round(box.x) + 30, height: 844 });
  await expect(clear).not.toBeInViewport({ ratio: 0.98 });
  await row.getByRole('button').nth(-2).focus();
  await page.keyboard.press('Tab');
  await expect(clear).toBeFocused();
  await expect(clear).toBeInViewport({ ratio: 0.98 });
});

test('at 390px the page tabs and filters scroll under the header', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  await page.goto(fixtureProjectPath('/insights'));
  await expect(page.locator('main [data-filter-bar]')).toContainText('Latest run');
  const menu = await page.getByRole('button', { name: 'Open navigation' }).boundingBox();
  if (!menu) throw new Error('the header draws its menu button');
  await page.getByRole('main').evaluate((main) => main.scrollTo(0, 60));
  await expect
    .poll(async () => (await page.locator('main [data-filter-bar]').boundingBox())?.y)
    .toBeLessThan(20);
  await page.mouse.click(menu.x + menu.width / 2, menu.y + menu.height / 2);
  await expect(page.getByRole('dialog', { name: 'Navigation' })).toBeVisible();
});

test('at 390px the Agent composer keeps its model row before the models load', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  await page.goto(fixtureProjectPath('/agent'));
  const attach = await page.getByRole('button', { name: 'Attach files' }).boundingBox();
  const model = await page.getByRole('button', { name: /^Model:/ }).boundingBox();
  if (!attach || !model) throw new Error('the composer draws its attach and model buttons');
  expect(model.y).toBeGreaterThanOrEqual(attach.y + attach.height);
});

for (const width of [1280, 375]) {
  test(`older run and engine preserve context through evidence at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { evidenceUrls } = await setup(page, {
      evidence: {
        items: [evidenceItem({ audit_id: AUDIT_EARLIER })],
        truncated: false,
      },
    });
    await page.goto(fixtureProjectPath(`/insights?run=${AUDIT_EARLIER}&engine=gemini`));
    await page.getByRole('button', { name: 'Gemini API', exact: true }).click();
    await expect(page).toHaveURL(/\/visibility\?.*tab=query-fanout/);
    await expect(page.getByRole('tabpanel')).toHaveCount(1);
    await expect.poll(() => evidenceUrls.at(-1)?.searchParams.get('audit_id')).toBe(AUDIT_EARLIER);
    const evidenceUrl = evidenceUrls.at(-1)!;
    expect(evidenceUrl.searchParams.get('engine')).toBe('gemini');
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/insights\\?.*run=${AUDIT_EARLIER}.*engine=gemini`));
  });
}
