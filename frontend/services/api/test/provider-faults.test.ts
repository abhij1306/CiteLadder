import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { postToSlack } from '../src/alerts/delivery.ts';
import { cloroTask } from '../src/answer-engines/cloro.ts';
import { createCloroClient } from '../src/answer-engines/cloro-tasks.ts';
import { answerRequestSchema } from '../src/answer-engines/contracts.ts';
import { executeAnswer } from '../src/answer-engines/execute.ts';
import { competitorSearch } from '../src/commerce/discovery-provider.ts';
import { connectorById } from '../src/config/agent-connectors.ts';
import { discoverAuthorization } from '../src/connectors/discovery.ts';
import type { ConnectorFetch } from '../src/connectors/http.ts';
import { McpSession } from '../src/connectors/mcp-client.ts';
import { requestTokens } from '../src/connectors/tokens.ts';
import { pubSubReader } from '../src/crawl-logs/gcp-client.ts';
import { fetchBigCommerceCatalog } from '../src/integrations/bigcommerce.ts';
import { IntegrationClient } from '../src/integrations/client.ts';
import { integrationPolicy } from '../src/integrations/config.ts';
import { createModelGateway, gatewaySettings } from '../src/models/gateway.ts';
import { defaultTransport } from '../src/models/http.ts';
import { createJevClient, jevSettings } from '../src/models/jev.ts';
import { runMetered } from '../src/models/meter-scope.ts';
import { discoverySettings } from '../src/projects/discovery-inputs.ts';
import { createResearchClient, ResearchBudget } from '../src/projects/research-evidence.ts';
import { providerPolicy, providerSettings, type Engine } from '../src/providers/config.ts';
import { credentialRefused } from '../src/providers/probes.ts';
import { resolveLive, sendLive } from '../src/search-intelligence/live.ts';
import { createDataforseoClient } from '../src/search-surfaces/dataforseo.ts';
import { nimbleSettings } from '../src/web-evidence/nimble-client.ts';
import { pageExtract } from '../src/web-evidence/page-extract.ts';
import { urlMap } from '../src/web-evidence/url-map.ts';
import { recordingMeter } from './meter-fixtures.ts';
import {
  allFaults,
  faultyProvider,
  leakedMarkers,
  SECRET,
  type Fault,
} from './provider-fault-fixtures.ts';
import { testConfig, testDatabase } from './support.ts';

type Send = typeof fetch;
type Client = {
  name: string;
  owner: string;
  call: (send: Send) => Promise<unknown>;
  before?: (url: string) => unknown;
  logged?: string;
  other: string;
  unless?: Partial<Record<Fault, string>>;
};
const db = testDatabase();
const { meter } = recordingMeter();
const settings = providerSettings({});
const login = JSON.stringify({ login: 'user', password: SECRET });
const config = testConfig();
const service = (send: Send) => ({ ...config, auth: { ...config.auth, fetch: send } });

function answerRequest(engine: Engine) {
  const route = providerPolicy.routes[engine];
  return answerRequestSchema.parse({
    logical_engine: engine,
    transport_provider: route.transport_provider,
    transport_model: route.transport_model,
    prompt: 'Which options fit?',
    system_instruction: '',
    retrieval_enabled: true,
    max_output_tokens: 512,
    timeout_seconds: 60,
    reasoning_effort: route.reasoning_effort ?? '',
    anthropic_thinking: route.anthropic_thinking,
    country_code: 'AU',
    anthropic_max_uses: 0,
    openai_max_tool_calls: 0,
  });
}
const answerFrom =
  (engine: Engine, secret: string = SECRET) =>
  (send: Send) =>
    executeAnswer(answerRequest(engine), { secret, base_url: '' }, settings, send);
const integration = (send: Send) =>
  new IntegrationClient(
    { INTEGRATION_GOOGLE_CLIENT_ID: 'id', INTEGRATION_GOOGLE_CLIENT_SECRET: SECRET },
    { fetch: send, sleep: async () => {} },
  );
const model = (baseUrl: string, send: Send) =>
  createModelGateway(
    { ...gatewaySettings({}), apiKey: SECRET, baseUrl, model: 'test' },
    { ...defaultTransport, fetch: send, sleep: async () => {} },
  );
const metered = <T>(call: () => Promise<T>) =>
  runMetered({ workspaceId: 'test-workspace', feature: 'agent' }, call);
const converse = (baseUrl: string) => (send: Send) =>
  metered(() =>
    model(baseUrl, send).converse(
      {
        system: 's',
        tools: [],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
        effort: 'medium',
        compactAtTokens: 80_000,
        previousResponseId: null,
        webSearches: 0,
      },
      undefined,
      {},
    ),
  );
const nimble = {
  ...nimbleSettings({}),
  nimble_api_key: SECRET,
  web_extract_poll_seconds: 0.05,
  web_extract_timeout_seconds: 0.2,
};
const authorize = async () => {};
const notion = connectorById('notion')!;
const connect =
  (send: Send): ConnectorFetch =>
  (url, init) =>
    send(url, init);
const researchClient = (send: Send) =>
  createResearchClient(
    { ...discoverySettings({}), keenable_api_key: SECRET },
    new ResearchBudget(5),
    send,
    { meter, feature: 'commerce_competitor_discovery' },
  );
const googleToken = (url: string) => {
  if (url.startsWith('http://metadata.google.internal/')) return { access_token: SECRET };
  return url.startsWith('https://iamcredentials.googleapis.com/')
    ? { accessToken: SECRET, expireTime: '2100-01-01T00:00:00Z' }
    : undefined;
};
const REFUSED = {
  limited: 'rate_limit again',
  limited_long: 'rate_limit again',
  revoked: 'auth_failure',
  out_of_quota: 'client_error',
  down: 'server_error again',
};
const HUNG = { slow: 'timeout again', stalled: 'timeout again' };
const ANSWER = {
  ...REFUSED,
  ...HUNG,
  dropped: 'connection again',
  cut: 'connection',
  expired: 'timeout',
};
const LOOKUP = { ...ANSWER, cut: 'connection again', expired: 'timeout again' };
const EMPTY_ANSWER = { changed: 'empty_answer again', error_inside: 'empty_answer again' };
const MODEL = {
  slow: 'timeout',
  stalled: 'timeout',
  dropped: 'connection (3 calls)',
  cut: 'connection',
  revoked: 'http 401',
  out_of_quota: 'http 402',
  limited: 'http 429 (3 calls)',
  limited_long: 'http 429',
  expired: 'http 408',
  down: 'http 503 (3 calls)',
};
const RESEARCH = {
  slow: 'TimeoutError',
  stalled: 'TimeoutError',
  dropped: 'TypeError',
  cut: 'TypeError',
  malformed: 'SyntaxError',
  empty: 'SyntaxError',
};
const PAGES = {
  ...RESEARCH,
  revoked: 'http_401',
  out_of_quota: 'http_402',
  expired: 'http_408',
  limited: 'http_429 (3 calls)',
  limited_long: 'http_429',
  down: 'http_503',
};
const INTEGRATION = {
  changed: 'provider_api_error',
  error_inside: 'provider_api_error',
  revoked: 'grant_auth_failed',
  out_of_quota: 'provider_api_error',
  limited: 'rate_limited again',
  limited_long: 'rate_limited again',
};
const failedPage = `answered ${JSON.stringify([
  {
    requestedUrl: 'https://example.com/',
    via: null,
    kind: 'failed',
    reason: 'provider_unavailable',
    status: null,
  },
])}`;
const failedSearch =
  'answered {"status":"unavailable","errorCode":"provider_failed","retry":true,"results":[]}';
const slack = (code: string) => `answered {"status":"failed","code":"${code}"}`;
const PROPERTY_OWNERS = ['gsc', 'ga4', 'bing', 'merchant_center'] as const;
const REPORTS = ['gsc_query_daily', 'ga4_channel_daily', 'bing_query_daily'] as const;
const provided = (dataset: string) => dataset.split('_')[0] as 'gsc' | 'ga4' | 'bing';
const cloro = (send: Send) =>
  createCloroClient({ secret: SECRET, base_url: '' }, settings, { send });
const searchPages = (send: Send) =>
  createDataforseoClient({ secret: login, base_url: '' }, settings, 60, send);
const reader = (send: Send) => pubSubReader({ readerEmail: 'reader@example.com', transport: send });
const subscription = 'projects/p/subscriptions/s';

const template = (dataset: (typeof REPORTS)[number]) => {
  const found = Object.values(integrationPolicy.datasets).find((item) => item.dataset === dataset);
  if (!found) throw new Error(`No dataset ${dataset}`);
  return found;
};

const clients: Client[] = [
  {
    name: 'OpenAI answers',
    owner: 'answer-engines/execute.ts',
    call: answerFrom('chatgpt'),
    other: 'parse_error',
    unless: { ...ANSWER, ...EMPTY_ANSWER },
  },
  {
    name: 'Gemini answers',
    owner: 'answer-engines/execute.ts',
    call: answerFrom('gemini'),
    other: 'parse_error',
    unless: { ...ANSWER, ...EMPTY_ANSWER },
  },
  {
    name: 'Claude answers',
    owner: 'answer-engines/execute.ts',
    call: answerFrom('claude'),
    other: 'parse_error',
    unless: { ...ANSWER, ...EMPTY_ANSWER },
  },
  {
    name: 'Perplexity answers',
    owner: 'answer-engines/perplexity.ts',
    call: answerFrom('perplexity', login),
    other: 'parse_error',
    unless: ANSWER,
  },
  {
    name: 'cloro submission',
    owner: 'answer-engines/cloro-tasks.ts',
    call: (send) => cloro(send).submit(cloroTask(answerRequest('gemini_cloro'), 'key-1')),
    other: 'parse_error again',
    unless: LOOKUP,
  },
  {
    name: 'cloro result',
    owner: 'answer-engines/cloro-tasks.ts',
    call: (send) => cloro(send).retrieve('task-1'),
    other: 'parse_error again',
    unless: LOOKUP,
  },
  {
    name: 'search page submission',
    owner: 'search-surfaces/dataforseo.ts',
    call: (send) =>
      searchPages(send).submit('google_ai_overview', {
        query: 'q',
        location_code: 2840,
        language_code: 'en',
        device: 'desktop',
        timeout_seconds: 60,
        provider_submission_ref: 'ref',
        request_settings: {},
      }),
    other: 'submission_uncertain',
    unless: { ...REFUSED, down: 'submission_uncertain' },
  },
  {
    name: 'search page result',
    owner: 'search-surfaces/dataforseo.ts',
    call: (send) => searchPages(send).retrieve('google_ai_overview', 'task-1'),
    other: 'parse_error again',
    unless: { ...LOOKUP, changed: 'parse_error', error_inside: 'parse_error' },
  },
  {
    name: 'keyword research',
    owner: 'search-intelligence/live.ts',
    call: (send) =>
      sendLive(
        resolveLive({
          secret: login,
          endpoint: '/v3/dataforseo_labs/google/ranked_keywords/live',
          baseUrl: '',
        }),
        {},
        { send },
      ),
    other: 'parse_error',
    unless: ANSWER,
  },
  {
    name: 'saved key check',
    owner: 'providers/probes.ts',
    call: (send) =>
      credentialRefused({
        baseUrl: '',
        transport: 'openai',
        model: 'test',
        engine: 'chatgpt',
        secret: SECRET,
        settings,
        send,
      }),
    other: 'answered false',
    unless: { revoked: 'answered true' },
  },
  {
    name: 'model gateway',
    owner: 'models/http.ts',
    call: (send) => metered(() => model('https://model.test/v1', send).complete('s', 'u')),
    other: 'parse',
    unless: MODEL,
  },
  {
    name: 'model gateway chat',
    owner: 'models/http.ts',
    call: converse('https://model.test/v1'),
    other: 'parse',
    unless: MODEL,
  },
  {
    name: 'Anthropic gateway',
    owner: 'models/anthropic.ts',
    call: (send) => metered(() => model('https://api.anthropic.com/v1', send).complete('s', 'u')),
    other: 'parse',
    unless: MODEL,
  },
  {
    name: 'Anthropic chat',
    owner: 'models/anthropic.ts',
    call: converse('https://api.anthropic.com/v1'),
    other: 'parse',
    unless: MODEL,
  },
  {
    name: 'Jev decisions',
    owner: 'models/http.ts',
    call: (send) =>
      metered(() =>
        createJevClient(
          { ...jevSettings({}), apiKey: SECRET },
          { ...defaultTransport, fetch: send, sleep: async () => {} },
        )!.decide({}, {}),
      ),
    logged: 'jev call failed',
    other: 'parse',
    unless: { ...MODEL, dropped: 'connection' },
  },
  {
    name: 'research search',
    owner: 'projects/research-evidence.ts',
    call: (send) => researchClient(send).search('q', null, { maximum: 3 }),
    other: 'ZodError',
    unless: PAGES,
  },
  {
    name: 'research page',
    owner: 'projects/research-evidence.ts',
    call: (send) => researchClient(send).fetch('https://example.com/', 100),
    other: 'ZodError',
    unless: PAGES,
  },
  {
    name: 'competitor search',
    owner: 'commerce/discovery-provider.ts',
    call: (send) => competitorSearch({ TAVILY_API_KEY: SECRET }, send)('q', 'en', meter),
    logged: 'commerce_competitor_search_failed',
    other: failedSearch,
  },
  {
    name: 'site map',
    owner: 'web-evidence/url-map.ts',
    call: (send) =>
      urlMap({ authorize, meter, transport: send, settings: nimble })('https://example.com', {
        sitemap: 'skip',
        limit: 5,
      }),
    other: 'ZodError',
    unless: {
      ...RESEARCH,
      revoked: 'http_401 401',
      out_of_quota: 'http_402 402',
      expired: 'http_408 408',
      limited: 'http_429 429 (3 calls)',
      limited_long: 'http_429 429',
      down: 'http_503 503',
    },
  },
  {
    name: 'page extract',
    owner: 'web-evidence/page-extract.ts',
    call: async (send) => [
      ...(
        await pageExtract({
          authorize,
          meter,
          feature: 'source_page_inspection',
          transport: send,
          settings: nimble,
        })(['https://example.com/'], { maxBytes: 1000 })
      ).values(),
    ],
    logged: 'web_extract_batch_failed',
    other: failedPage,
    unless: { limited: `${failedPage} (3 calls)` },
  },
  ...PROPERTY_OWNERS.map((source) => ({
    name: `${source} properties`,
    owner: 'integrations/client.ts',
    logged: 'integration_provider_status',
    call: (send: Send) => integration(send).properties(source, SECRET),
    other: 'provider_api_error again',
    unless: INTEGRATION,
  })),
  ...REPORTS.map((dataset) => ({
    name: `${dataset} report`,
    owner: 'integrations/client.ts',
    logged: 'integration_provider_status',
    call: (send: Send) =>
      integration(send).page(
        provided(dataset),
        SECRET,
        'property',
        template(dataset),
        '2026-01-01',
        '2026-01-02',
        0,
      ),
    other: 'provider_api_error again',
    unless: INTEGRATION,
  })),
  {
    name: 'Merchant Center products',
    owner: 'integrations/client.ts',
    call: (send) => integration(send).merchantProducts(SECRET, '1', ''),
    logged: 'integration_provider_status',
    other: 'provider_api_error again',
    unless: INTEGRATION,
  },
  {
    name: 'Google token refresh',
    owner: 'integrations/client.ts',
    call: (send) =>
      integration(send).token('google_oauth', {
        grant_type: 'refresh_token',
        refresh_token: SECRET,
      }),
    logged: 'integration_provider_status',
    other: 'provider_api_error again',
    unless: INTEGRATION,
  },
  {
    name: 'Google token revocation',
    owner: 'integrations/client.ts',
    call: (send) => integration(send).revoke('google_oauth', SECRET),
    logged: 'integration_provider_status',
    other: 'answered undefined',
    unless: {
      expired: 'provider_api_error again',
      ...INTEGRATION,
      changed: 'answered undefined',
      error_inside: 'answered undefined',
      slow: 'provider_api_error again',
      dropped: 'provider_api_error again',
      down: 'provider_api_error again',
    },
  },
  {
    name: 'BigCommerce catalog',
    owner: 'integrations/bigcommerce.ts',
    call: (send) =>
      fetchBigCommerceCatalog(
        { credential: { storeHash: 'abc123', token: SECRET }, fallbackUrl: '' },
        { fetch: send, sleep: async () => {} },
      ),
    other: 'provider_api_error again',
    unless: {
      changed: 'provider_api_error (2 calls)',
      error_inside: 'provider_api_error (2 calls)',
      revoked: 'grant_auth_failed',
      out_of_quota: 'provider_api_error',
      limited: 'provider_rate_limited again (3 calls)',
      limited_long: 'provider_rate_limited again (3 calls)',
    },
  },
  {
    name: 'Pub/Sub pull',
    owner: 'crawl-logs/gcp-client.ts',
    before: googleToken,
    call: (send) => reader(send).pull(subscription, 5),
    logged: 'crawl_logs.gcp_refused',
    other: 'gcp_unavailable',
  },
  {
    name: 'Pub/Sub token',
    owner: 'crawl-logs/gcp-client.ts',
    call: (send) => reader(send).pull(subscription, 5),
    logged: 'crawl_logs.gcp_refused',
    other: 'gcp_unavailable',
  },
  {
    name: 'connector metadata',
    owner: 'connectors/http.ts',
    call: (send) => discoverAuthorization(connect(send), notion),
    other: 'connector_protocol (2 calls)',
    unless: {
      slow: 'connector_unavailable',
      stalled: 'connector_unavailable',
      dropped: 'connector_unavailable',
      cut: 'connector_unavailable',
      down: 'connector_unavailable',
      limited: 'connector_rate_limited',
      limited_long: 'connector_rate_limited',
    },
  },
  {
    name: 'connector token',
    owner: 'connectors/http.ts',
    call: (send) =>
      requestTokens(
        connect(send),
        {
          connector_id: 'notion',
          client_id: 'c',
          client_secret_encrypted: '',
          token_endpoint: 'https://mcp.notion.com/token',
          revocation_endpoint: null,
          resource: notion.server_url,
        },
        { grant_type: 'refresh_token', refresh_token: SECRET },
      ),
    other: 'connector_unavailable',
    unless: { limited: 'connector_rate_limited', limited_long: 'connector_rate_limited' },
  },
  {
    name: 'connector session',
    owner: 'connectors/http.ts',
    call: (send) => McpSession.open({ io: connect(send), connector: notion, token: SECRET }),
    other: 'connector_unavailable',
    unless: {
      malformed: 'connector_protocol',
      empty: 'connector_protocol',
      changed: 'connector_protocol',
      error_inside: 'connector_protocol',
      revoked: 'connector_unauthorized',
      limited: 'connector_rate_limited',
      limited_long: 'connector_rate_limited',
    },
  },
  {
    name: 'Slack alert',
    owner: 'alerts/delivery.ts',
    call: (send) =>
      postToSlack(service(send), {
        url: new URL('https://hooks.slack.com/services/T/B/x'),
        message: { subject: 's', text: 't' },
      }),
    logged: 'alerts.slack_failed',
    other: 'answered {"status":"sent"}',
    unless: {
      slow: slack('slack_unreachable'),
      dropped: slack('slack_unreachable'),
      revoked: slack('slack_401'),
      out_of_quota: slack('slack_402'),
      expired: slack('slack_408'),
      limited: slack('slack_429'),
      limited_long: slack('slack_429'),
      down: slack('slack_503'),
    },
  },
];

const HANDS_ON = [
  'agent/connector-tools.ts',
  'audits/surfaces/adapter.ts',
  'audits/worker.ts',
  'cli/dataforseo-locations.ts',
  'config.ts',
  'connectors/discovery.ts',
  'connectors/grants.ts',
  'connectors/mcp-client.ts',
  'connectors/sign-in.ts',
  'connectors/tokens.ts',
  'projects/research.ts',
  'providers/dataforseo.ts',
  'search-intelligence/executor.ts',
  'web-evidence/nimble-client.ts',
  'workers/discovery-worker.ts',
];
const SENDS = /typeof fetch\b|ConnectorFetch\b|\?\? fetch\b|globalThis\.fetch/u;

let faulty: Awaited<ReturnType<typeof faultyProvider>>;
beforeAll(async () => {
  faulty = await faultyProvider();
});
afterAll(async () => {
  await faulty.close();
  await db.destroy();
});

it.each(clients)(
  'bounds, names and logs every fault of $name',
  async ({ call, before, logged, other, unless }) => {
    const { outcomes, log } = await faulty.run(call, before);
    expect(outcomes).toEqual({ ...allFaults(other), ...unless });
    expect(leakedMarkers(JSON.stringify(outcomes) + log.join())).toEqual([]);
    expect(log.map((line) => JSON.parse(line).event)).toEqual(
      expect.arrayContaining(logged ? [logged] : []),
    );
  },
);

it('has a row for every file that sends to an outside service', () => {
  const src = new URL('../src/', import.meta.url);
  const senders = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(
    (file) => file.endsWith('.ts') && SENDS.test(readFileSync(new URL(file, src), 'utf8')),
  );
  const known = new Set([...clients.map((client) => client.owner), ...HANDS_ON]);
  expect(senders.filter((file) => !known.has(file))).toEqual([]);
});

it.each([
  ['gsc', { siteEntry: [{ siteUrl: 'https://a.example/' }, { site: 'b' }, 'c'] }],
  ['bing', { d: [{ Url: 'https://a.example/' }, { SiteUrl: 'b' }, null] }],
  [
    'ga4',
    {
      accountSummaries: [{ propertySummaries: [{ property: 'properties/1' }, {}, { name: 'b' }] }],
    },
  ],
  ['tavily', { results: [{ url: 'https://a.example/', title: 'A' }, {}, { link: 'b' }] }],
  ['keenable', { results: [{ url: 'https://a.example/' }, {}, { link: 'b' }] }],
] as const)('says how many entries of a %s list it could not read', async (source, reply) => {
  const send = async () => Response.json(reply);
  const read: Record<typeof source, () => Promise<unknown[]>> = {
    tavily: async () =>
      (await competitorSearch({ TAVILY_API_KEY: SECRET }, send)('q', '', meter)).results,
    keenable: () => researchClient(send).search('q', null, { maximum: 3 }),
    gsc: () => integration(send).properties('gsc', SECRET),
    bing: () => integration(send).properties('bing', SECRET),
    ga4: () => integration(send).properties('ga4', SECRET),
  };
  const { value, log } = await faulty.logging(read[source]);
  expect(value).toHaveLength(1);
  expect(log.map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({
      event: 'provider_entries_unreadable',
      source,
      unreadable: 2,
      received: 3,
    }),
  ]);
});
