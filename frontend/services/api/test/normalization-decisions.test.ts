import { describe, expect, it } from 'vitest';
import { executionFrozenProvenance } from '../src/analysis/provenance.ts';
import { policy } from '../src/config.ts';
import { aiReferralSources } from '../src/analytics/ai-referrals.ts';
import { metricSeriesPoints } from '../src/analytics/metric-series.ts';
import {
  domainMatches,
  isGroundingRedirect,
  isSearchResultsPage,
  linkDomain,
  normalizeDomain,
  siteDomain,
} from '../src/analysis/domains.ts';
import { landingPage, pathIdentity } from '../src/page-identity.ts';
import {
  classifySourceDomain,
  profileOwner,
} from '../src/analysis/opportunities/source-patterns.ts';
import { epochMicros, parseDatetime } from '../src/http/datetimes.ts';
import { RequestValidationError, validateParams } from '../src/http/params.ts';

describe('recorded evidence normalization', () => {
  it('never turns a malformed retrieval flag into false, and fails without a frozen policy', () => {
    const input = {
      requestSnapshot: { retrieval_enabled: 'false' },
      routeSnapshot: null,
      auditConfiguration: { measurement_policy: { retrieval_enabled: true } },
    };
    expect(executionFrozenProvenance(input)).toBe(true);
    expect(() => executionFrozenProvenance({ ...input, auditConfiguration: null })).toThrow();
    expect(
      executionFrozenProvenance({ ...input, requestSnapshot: { retrieval_enabled: false } }),
    ).toBe(false);
  });
  it('rejects ambiguous session counts without turning missing or false into zero', () => {
    expect(
      aiReferralSources([{ ai_source: 'chatgpt', sessions: '12', share: null }])[0]?.sessions,
    ).toBe(12);
    for (const sessions of [true, false, null, '', 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(() => aiReferralSources([{ sessions }])).toThrow();
    expect(
      metricSeriesPoints([
        { date: '2026-01-01', value: null },
        { date: '2026-01-02', value: 0 },
      ]),
    ).toEqual([
      { date: '2026-01-01', value: null },
      { date: '2026-01-02', value: 0 },
    ]);
    for (const value of [true, false, Infinity, 'NaN'])
      expect(() => metricSeriesPoints([{ value }])).toThrow();
  });

  it('recognizes a Google redirect link on any Google host, and leaves its other pages alone', () => {
    for (const link of [
      'https://google.com/goto?url=CAESabc',
      'https://www.google.co.uk/goto?url=CAESabc&sa=X',
      'google.com.au/goto/?url=CAESabc',
      '//www.google.de/goto?url=CAESabc',
      '/goto?url=CAESabc',
    ])
      expect(isGroundingRedirect(link), link).toBe(true);
    for (const link of [
      'https://www.google.com/search?q=shoes',
      'https://www.google.com/maps/place/shop',
      'https://google.com/gotoshop?url=a',
      'https://shop.example/goto?url=a',
      'https://google.evil.example/goto?url=a',
    ])
      expect(isGroundingRedirect(link), link).toBe(false);
    const hidden = 'https://google.com/goto?url=CAESabc';
    expect(linkDomain({ url: hidden, domain: 'google.com' })).toBe('');
    expect(linkDomain({ url: hidden, domain: 'Acme Shoes' })).toBe('');
    expect(linkDomain({ url: hidden, domain: 'www.acme.co.uk' })).toBe('acme.co.uk');
    expect(linkDomain({ url: hidden, domain: 'shop.acme.com' })).toBe('shop.acme.com');
    expect(linkDomain({ url: 'https://google.com/maps', domain: 'google.com' })).toBe('google.com');
  });

  it('uses URL host identity without accepting a lookalike suffix', () => {
    expect(normalizeDomain('https://WWW.münchen.example/path')).toBe('xn--mnchen-3ya.example');
    expect(normalizeDomain('https://[broken/')).toBe('');
    expect(domainMatches('https://docs.brand.test/a', 'brand.test')).toBe(true);
    expect(domainMatches('brand.test.evil.test', 'brand.test')).toBe(false);
    expect(normalizeDomain('https://Brand.COM./pricing')).toBe('brand.com');
    expect(domainMatches('https://www.brand.com./pricing', 'brand.com')).toBe(true);
    const p = policy.opportunity.source_patterns;
    expect(classifySourceDomain('google.com', true, null)).toBe(p.SOURCE_CLASS_BRAND_OWNED);
    expect(classifySourceDomain('google.com', false, 'Competitor')).toBe(
      p.SOURCE_CLASS_COMPETITOR_OWNED,
    );
    expect(classifySourceDomain('google.com', false, null)).toBe(p.SOURCE_CLASS_SEARCH_SURFACE);
    expect(classifySourceDomain('google.evil.test', false, null)).toBe(
      p.SOURCE_CLASS_OTHER_THIRD_PARTY,
    );
  });

  it.each([
    ['https://www.facebook.com/bestandless', { owned: true, competitor: null }],
    ['https://x.com/BestandLess/status/1', { owned: true, competitor: null }],
    ['https://au.linkedin.com/company/best-&-less', { owned: true, competitor: null }],
    ['https://www.threads.net/@bestandless_au', { owned: true, competitor: null }],
    ['https://www.instagram.com/kmartaus/', { owned: false, competitor: 'Kmart' }],
    ['https://www.facebook.com/someoneelse', { owned: false, competitor: null }],
    ['https://bestandless.example/bestandless', { owned: false, competitor: null }],
    ['https://www.linkedin.com/in/bestandless', { owned: false, competitor: null }],
  ])('reads the profile handle of %s as its owner', (url, expected) => {
    expect(
      profileOwner(url, {
        brandAliases: ['bestandless', 'Best & Less AU'],
        ownedDomains: ['bestandless.com.au'],
        competitors: [
          {
            id: null,
            name: 'Kmart',
            aliases: ['Kmart'],
            domains: ['kmart.com.au', 'kmartaus.example'],
          },
        ],
      }),
    ).toEqual(expected);
  });

  it('keeps a site on a shared platform whole, and other sites at their registrable domain', () => {
    expect(siteDomain('https://www.shop.acme.co.uk/a')).toBe('acme.co.uk');
    expect(siteDomain('acme.myshopify.com')).toBe('acme.myshopify.com');
    expect(siteDomain('https://acme.github.io/docs')).toBe('acme.github.io');
    expect(siteDomain('blog.acme.wordpress.com')).toBe('acme.wordpress.com');
    expect(siteDomain('wordpress.com')).toBe('wordpress.com');
    expect(siteDomain('https://[broken/')).toBeNull();
    const owned = siteDomain('acme.myshopify.com');
    expect(domainMatches('https://acme.myshopify.com/products/a', owned)).toBe(true);
    expect(domainMatches('https://rival.myshopify.com/products/a', owned)).toBe(false);
  });

  it('reads a grounding redirect from its host, never a substring', () => {
    expect(
      isGroundingRedirect('https://vertexaisearch.cloud.google.com/grounding-api-redirect/x'),
    ).toBe(true);
    expect(isGroundingRedirect('grounding-api-redirect/xyz')).toBe(true);
    expect(isGroundingRedirect('evil-grounding-api-redirect.example')).toBe(false);
    expect(isGroundingRedirect('https://pub.example/a?ref=grounding-api-redirect')).toBe(false);
  });

  it('reads a search results page from its host and path', () => {
    for (const url of [
      'https://www.google.com/search?q=acme',
      'https://google.co.uk/search?ibp=oshop&q=acme',
      'https://www.bing.com/search?q=acme',
      'https://duckduckgo.com/?q=acme',
      'https://html.duckduckgo.com/html/?q=acme',
      'https://search.yahoo.com/search?p=acme',
      'https://yandex.ru/search/?text=acme',
      'https://www.baidu.com/s?wd=acme',
      'https://search.yahoo.co.jp/search?p=acme',
      'www.google.com/search?q=acme',
    ])
      expect(isSearchResultsPage(url), url).toBe(true);
    for (const url of [
      'https://developers.google.com/search/docs',
      'https://www.google.com/maps/place/acme',
      'https://pub.example/search?q=acme',
      'https://duckduckgo.com/about',
      'https://duckduckgo.com/',
      'https://www.google.com/search/howsearchworks/',
      'https://www.google.com/search/about/',
      'https://notgoogle.com/search',
      'not a url',
    ])
      expect(isSearchResultsPage(url), url).toBe(false);
  });

  it('keeps landing-page and crawl-path identities, persisted join keys, byte for byte', () => {
    const hosts = new Set(['www.example.com', 'xn--bcher-kva.example']);
    expect(landingPage('/Guides/./best?utm_source=x#top', 'WWW.Example.com', hosts)).toBe(
      'https://www.example.com/Guides/best',
    );
    expect(landingPage('/Docs/caf%C3%A9', 'xn--bcher-kva.example', hosts)).toBe(
      'https://xn--bcher-kva.example/Docs/caf%C3%A9',
    );
    expect(landingPage('/x', 'evil.test', hosts)).toBeNull();
    expect(pathIdentity('/Docs/caf%C3%A9?x=1', 'https://Bücher.example')).toEqual({
      display_path: '/Docs/café',
      canonical_url: 'https://xn--bcher-kva.example/Docs/caf%C3%A9',
      identity: 'exact',
      identity_reason: null,
      url_hash: 'eab21221180f091f09f75d437afba34ad162d39455885504c5b9e2b785c74a95',
      folder: '/Docs/café',
      resource_class: 'page',
    });
    expect(pathIdentity('/a/./b/token=abc123', 'https://example.com')).toMatchObject({
      display_path: '/a/b/[redacted]',
      canonical_url: null,
      identity: 'non_joinable',
      url_hash: null,
    });
  });
});

it('parses ISO timestamps without losing PostgreSQL microseconds', () => {
  const utc = parseDatetime('2026-01-01T00:00:00.123456Z')!;
  const offset = parseDatetime('2026-01-01T05:30:00.123456+05:30')!;
  expect(epochMicros(utc)).toBe(epochMicros(offset));
  expect(epochMicros(utc) % 1_000_000n).toBe(123456n);
  expect(parseDatetime('2026-02-30T00:00:00Z')).toBeNull();
  expect(parseDatetime('0000-01-01T00:00:00Z')).toBeNull();
  expect(parseDatetime('2026-01-01 00:00:00')).toBeNull();
  expect(parseDatetime('2026-01-01')).toMatchObject({ hour: 0, offsetSeconds: null });
  expect(parseDatetime('2026-01-01T10:15')).toMatchObject({ hour: 10, minute: 15, second: 0 });
  expect(parseDatetime('2026-01-01T00:00:00Zjunk')).toBeNull();
});

it('reads float parameters in decimal notation only', () => {
  const specs = { path: {}, query: { min: { scalar: { kind: 'float' as const } } } };
  expect(validateParams(specs, { path: {}, search: 'min=1.5e1' }).query).toEqual({ min: 15 });
  for (const min of ['0x10', 'Infinity', ''])
    expect(() => validateParams(specs, { path: {}, search: `min=${min}` })).toThrow(
      RequestValidationError,
    );
});

it('collects invalid parameter locations in the 422 envelope', () => {
  try {
    validateParams(
      {
        path: { id: { scalar: { kind: 'uuid' }, required: true } },
        query: { limit: { scalar: { kind: 'int' } } },
      },
      { path: { id: 'bad' }, search: 'limit=9007199254740992' },
    );
    expect.fail('invalid request accepted');
  } catch (error) {
    expect(error).toBeInstanceOf(RequestValidationError);
    expect(error).toMatchObject({
      status: 422,
      code: 'validation_error',
      details: { errors: [{ loc: ['id'] }, { loc: ['limit'] }] },
    });
  }
});
