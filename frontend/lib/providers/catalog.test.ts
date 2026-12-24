// @vitest-environment node
import { describe, expect, it } from 'vite-plus/test';

import type { ProviderConnection } from '@citeladder/contracts';

import {
  buildEngineCards,
  buildProviderGroups,
  connectionForTransport,
  isConfigured,
  isVerified,
  mergeRoutePayload,
  transportForEngine,
} from './catalog';
import { engineCatalog } from './engines';
import { providerCatalogFixture } from '@/test/provider-catalog-fixture';

function connection(overrides: Partial<ProviderConnection> = {}): ProviderConnection {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    workspace_id: '22222222-2222-4222-8222-222222222222',
    transport_provider: 'openai',
    base_url: null,
    active: true,
    api_key_set: true,
    last_test_status: 'ok',
    created_at: '2026-08-01T00:00:00Z',
    updated_at: '2026-08-01T00:00:00Z',
    ...overrides,
  } as ProviderConnection;
}

describe('engine catalogue', () => {
  const engines = engineCatalog(providerCatalogFixture as never);

  it('orders and labels engines as the catalogue serves them', () => {
    expect(engines.order.map((engine) => [engine, engines.label(engine)])).toEqual([
      ['chatgpt_search', 'ChatGPT Search'],
      ['gemini_consumer', 'Gemini'],
      ['meta_ai', 'Meta AI'],
      ['chatgpt', 'ChatGPT API'],
      ['gemini', 'Gemini API'],
      ['claude', 'Claude API'],
      ['google_ai_overview', 'Google AI Overview'],
      ['google_ai_mode', 'Google AI Mode'],
    ]);
  });

  it('names the provider only when another listed engine shares the label', () => {
    const metaAi = providerCatalogFixture.engines.find(
      (engine) => engine.logical_engine === 'meta_ai',
    );
    const shared = engineCatalog({
      ...providerCatalogFixture,
      engines: [
        ...providerCatalogFixture.engines,
        { ...metaAi, logical_engine: 'gemini_cloro', label: 'Gemini' },
      ],
    } as never);
    const named = (among: string[]) => among.map((key) => shared.provider({ key, among }));
    expect(named(['gemini_consumer', 'gemini_cloro', 'meta_ai', 'chatgpt'])).toEqual([
      'DataForSEO',
      'cloro',
      null,
      null,
    ]);
    expect(named(['gemini_cloro', 'gemini_cloro', 'meta_ai'])).toEqual([null, null, null]);
  });

  it('falls back to the raw key for an engine the catalogue does not list', () => {
    expect(engines.label('perplexity')).toBe('perplexity');
    expect(engineCatalog(undefined).label('chatgpt')).toBe('chatgpt');
  });

  it('tells observed surfaces from asked engines by their route', () => {
    expect(engines.order.filter(engines.isObserved)).toEqual([
      'chatgpt_search',
      'gemini_consumer',
      'google_ai_overview',
      'google_ai_mode',
    ]);
    expect(engines.order.filter(engines.isSearchSurface)).toEqual([
      'google_ai_overview',
      'google_ai_mode',
    ]);
  });
});

describe('connection lookup', () => {
  it('finds the connection serving a transport', () => {
    const openai = connection({ transport_provider: 'openai' });
    const google = connection({ transport_provider: 'google' });

    expect(connectionForTransport([openai, google], 'google')).toBe(google);
  });

  it('is undefined when no connection serves the transport', () => {
    expect(connectionForTransport([connection()], 'anthropic')).toBeUndefined();
    expect(connectionForTransport([], 'openai')).toBeUndefined();
  });
});

describe('configured vs verified', () => {
  it('treats a stored key as configured', () => {
    expect(isConfigured(connection({ api_key_set: true }))).toBe(true);
  });

  it.each([
    ['no key stored', connection({ api_key_set: false })],
    ['the flag absent', connection({ api_key_set: undefined })],
    ['no connection at all', undefined],
  ])('is not configured with %s', (_name, value) => {
    expect(isConfigured(value)).toBe(false);
  });

  it('verifies a stored key whose latest probe succeeded', () => {
    expect(isVerified(connection({ api_key_set: true, last_test_status: 'ok' }))).toBe(true);
  });

  it.each(['', 'failed', 'error', 'pending'])(
    'does not verify a stored key whose probe status is %j',
    (status) => {
      const stored = connection({ api_key_set: true, last_test_status: status });
      expect(isConfigured(stored)).toBe(true);
      expect(isVerified(stored)).toBe(false);
    },
  );

  it('does not verify a successful probe with no key stored', () => {
    expect(isVerified(connection({ api_key_set: false, last_test_status: 'ok' }))).toBe(false);
  });

  it('does not verify a missing connection', () => {
    expect(isVerified(undefined)).toBe(false);
  });
});

describe('mergeRoutePayload', () => {
  it('adds the engine to a connection that has no routes yet', () => {
    expect(mergeRoutePayload(undefined, ['chatgpt'])).toEqual([
      { logical_engine: 'chatgpt', is_default: false },
    ]);
  });

  it('preserves other engines already on the same direct connection', () => {
    const existing = connection({
      routes: [{ logical_engine: 'gemini', is_default: true }],
    } as Partial<ProviderConnection>);

    expect(mergeRoutePayload(existing, ['chatgpt'])).toEqual([
      { logical_engine: 'gemini', is_default: true },
      { logical_engine: 'chatgpt', is_default: false },
    ]);
  });

  it('does not duplicate an engine that is already routed', () => {
    const existing = connection({
      routes: [{ logical_engine: 'chatgpt', is_default: true }],
    } as Partial<ProviderConnection>);

    expect(mergeRoutePayload(existing, ['chatgpt'])).toEqual([
      { logical_engine: 'chatgpt', is_default: true },
    ]);
  });

  it('routes every engine a shared credential measures in one payload', () => {
    expect(mergeRoutePayload(undefined, ['chatgpt_search', 'gemini_consumer'])).toEqual([
      { logical_engine: 'chatgpt_search', is_default: false },
      { logical_engine: 'gemini_consumer', is_default: false },
    ]);
  });
});

describe('buildProviderGroups', () => {
  const catalog = providerCatalogFixture as unknown as Parameters<typeof buildEngineCards>[0];

  it('asks for each credential once, with every engine it measures', () => {
    const groups = buildProviderGroups(buildEngineCards(catalog));

    expect(
      groups.map((group) => [
        group.transport,
        group.credential_shape,
        group.engines.map((engine) => engine.logical_engine),
      ]),
    ).toEqual([
      [
        'dataforseo',
        'basic',
        ['chatgpt_search', 'gemini_consumer', 'google_ai_overview', 'google_ai_mode'],
      ],
      ['cloro', 'key', ['meta_ai']],
      ['openai', 'key', ['chatgpt']],
      ['google', 'key', ['gemini']],
      ['anthropic', 'key', ['claude']],
    ]);
    expect(transportForEngine(groups, 'gemini_consumer')).toBe('dataforseo');
  });

  it('omits an engine the catalog publishes no route for', () => {
    const withoutScrapers = {
      ...providerCatalogFixture,
      engines: providerCatalogFixture.engines.filter(
        (engine) => engine.routes[0]?.surface_kind !== 'llm_scraper',
      ),
    };
    const groups = buildProviderGroups(buildEngineCards(withoutScrapers as never));

    expect(
      groups
        .find((group) => group.transport === 'dataforseo')
        ?.engines.map((engine) => engine.logical_engine),
    ).toEqual(['google_ai_overview', 'google_ai_mode']);
    expect(transportForEngine(groups, 'chatgpt_search')).toBeNull();
  });
});
