import { describe, expect, it } from 'vitest';
import type { InternalLinkPage } from '@citeladder/contracts/site-health';

import { policy } from '../src/config.ts';
import { linkCandidates, planLinks } from '../src/site-health/internal-link-candidates.ts';
import { plansInline } from '../src/site-health/internal-link-prepare.ts';
import { computeOffThread } from '../src/workers/compute-thread.ts';
import {
  acceptsAnchor,
  sourcePassages,
  sourcePlacements,
  stopWordsFor,
} from '../src/site-health/internal-link-placements.ts';
import { projectLinks } from '../src/site-health/internal-link-publish.ts';
import { selectLinkPages, type PageSignal } from '../src/site-health/internal-link-selection.ts';

let counter = 0;
function page(path: string, title: string, overrides: Partial<InternalLinkPage> = {}) {
  counter += 1;
  const id = `00000000-0000-4000-9000-${String(counter).padStart(12, '0')}`;
  return {
    analysis_id: id,
    artifact_id: id,
    site_url_id: id,
    url: `https://shop.test${path}`,
    title: `${title} | Shop`,
    h1: title,
    description: '',
    excerpt: '',
    source_passages: sourcePassages(`${title} is a page that has nothing else to say here today.`),
    page_kind: 'category',
    contextual_inbound: 0,
    contextual_targets: [],
    links_complete: true,
    eligible_target: true,
    extractor_version: '1',
    ...overrides,
  } satisfies InternalLinkPage;
}
const prose = (text: string) => ({ source_passages: sourcePassages(text) });
const targetsOf = (pages: InternalLinkPage[], source: InternalLinkPage, context = {}) =>
  linkCandidates(pages, { context })
    .candidates.filter((candidate) => candidate.source === source.analysis_id)
    .map((candidate) => pages.find((item) => item.analysis_id === candidate.target)!.url);

describe('internal link locales', () => {
  const passage = 'The Guide 19 uses soft PWRRUN foam for comfortable daily training runs.';

  it('links only pages of the source locale', () => {
    const source = page('/CA/en_CA/guide-19/', 'Guide 19 wide', prose(passage));
    const canadian = page('/CA/en_CA/pwrrun/', 'PWRRUN');
    const french = page('/CA/fr_CA/pwrrun/', 'PWRRUN');
    const american = page('/en/pwrrun/', 'PWRRUN');
    expect(targetsOf([source, canadian, french, american], source)).toEqual([canadian.url]);
  });

  it('never suggests a locale twin of a page the source already links', () => {
    const source = page('/en/guide-19/', 'Guide 19 wide', prose(passage));
    const twin = page('/en/pwrrun/', 'PWRRUN');
    const pages = [source, twin];
    expect(targetsOf(pages, source)).toEqual([twin.url]);
    source.contextual_targets = ['https://shop.test/CA/en_CA/pwrrun/'];
    expect(targetsOf(pages, source)).toEqual([]);
  });

  it('reads hreflang alternates as twins when the paths differ', () => {
    const source = page('/en/guide-19/', 'Guide 19 wide', {
      ...prose(passage),
      contextual_targets: ['https://shop.test/CA/en_CA/foam/'],
    });
    const alternate = page('/en/pwrrun/', 'PWRRUN');
    const pages = [source, alternate];
    expect(targetsOf(pages, source)).toEqual([alternate.url]);
    const context = { [alternate.analysis_id]: { twins: ['https://shop.test/CA/en_CA/foam/'] } };
    expect(targetsOf(pages, source, context)).toEqual([]);
  });
});

describe('internal link candidate search', () => {
  it('ends cleanly at its time budget and the run reads as partial', () => {
    const pages = [
      page(
        '/a/',
        'Trail shoes',
        prose('Our trail shoes grip on every rocky descent you might face.'),
      ),
      page(
        '/b/',
        'Rocky descent',
        prose('Every rocky descent needs trail shoes with a firm grip.'),
      ),
    ];
    expect(linkCandidates(pages).candidates.length).toBeGreaterThan(0);
    const late = linkCandidates(pages, { deadline: performance.now() - 1 });
    expect(late).toEqual({ candidates: [], unscored_sources: 2 });
    const manifest = { pages, candidates: [], policy: policy.internal_links, omitted_pages: 0 };
    expect(projectLinks({ ...manifest, unscored_sources: 0 }, new Map()).state).toBe('completed');
    expect(projectLinks({ ...manifest, unscored_sources: 2 }, new Map()).state).toBe('partial');
  });
});

describe('internal link planning thread', () => {
  it('leaves the request thread once a few pages hold a lot of text', () => {
    const sentence = 'Our trail shoes grip on every rocky descent you might face. ';
    const input = (sentences: number) => ({
      pages: Array.from({ length: 20 }, (_, index) =>
        page(`/${index}/`, 'Trail shoes', prose(sentence.repeat(sentences))),
      ),
      context: {},
      budgetMs: 10_000,
    });
    expect(plansInline(input(1))).toBe(true);
    expect(plansInline(input(200))).toBe(false);
  });
  it('plans the same candidates off the request thread', async () => {
    const pages = [
      page(
        '/a/',
        'Trail shoes',
        prose('Our trail shoes grip on every rocky descent you might face.'),
      ),
      page(
        '/b/',
        'Rocky descent',
        prose('Every rocky descent needs trail shoes with a firm grip.'),
      ),
    ];
    const input = { pages, context: {}, budgetMs: 10_000 };
    const plan = await computeOffThread<ReturnType<typeof planLinks>>(
      new URL('../src/site-health/internal-link-thread.ts', import.meta.url),
      input,
      { memoryMb: policy.internal_links.compute_memory_mb, timeoutMs: 30_000 },
    );
    const pairs = (result: ReturnType<typeof planLinks>) =>
      result.candidates.map(({ source, target, placements }) => ({ source, target, placements }));
    expect(pairs(plan)).toEqual(pairs(planLinks(input)));
    expect(plan.requests).toHaveLength(2);
  });
});

describe('internal link passages and anchors', () => {
  it('keeps markup out of passages while offsets still point into the stored text', () => {
    const stored = '<p>Softer, updated PWRRUN foam gives a smooth ride on long runs.</p>';
    const [passage] = sourcePassages(stored);
    expect(passage!.text).toBe('Softer, updated PWRRUN foam gives a smooth ride on long runs.');
    expect(stored.slice(passage!.start, passage!.end)).toBe(passage!.text);
  });

  it('rejects function-word and generic one-word anchors by the page language', () => {
    const french = { stopWords: stopWordsFor('fr'), generic: new Set<string>() };
    const english = { stopWords: stopWordsFor('en'), generic: new Set<string>() };
    expect(acceptsAnchor('pour les', new Set(), french)).toBe(false);
    expect(acceptsAnchor('pour les', new Set(), english)).toBe(true);
    expect(acceptsAnchor('Shadow Originals', new Set(), french)).toBe(true);
    expect(acceptsAnchor('running', new Set(['running']), english)).toBe(true);
    const generic = { ...english, generic: new Set(['running']) };
    expect(acceptsAnchor('running', new Set(['running']), generic)).toBe(false);
  });

  it('prefers a Search Console query found verbatim in the passage over the lexical run', () => {
    const passages = sourcePassages(
      'Our trail running shoes grip on every rocky descent you face.',
    );
    const target = { terms: new Set(['trail', 'shoes']), names: ['Trail shoes'] };
    expect(sourcePlacements(passages, target)).toEqual([]);
    const anchors = (queries: string[]) =>
      sourcePlacements(passages, { ...target, queries }).map((placement) => placement.anchor);
    expect(anchors(['trail running shoes'])).toEqual(['trail running shoes']);
    expect(anchors(['running', 'mountain trail shoes'])).toEqual([]);
  });

  it('caps how often one anchor points at one destination', () => {
    const target = page('/pwrrun/', 'PWRRUN');
    const sources = [0, 1, 2].map((index) =>
      page(
        `/shoe-${index}/`,
        `Shoe ${index}`,
        prose(`Model ${index} adds soft PWRRUN cushioning underfoot for long runs.`),
      ),
    );
    const pages = [target, ...sources];
    const candidates = linkCandidates(pages).candidates.filter(
      (candidate) => candidate.target === target.analysis_id,
    );
    expect(candidates).toHaveLength(3);
    const decisions = new Map(
      candidates.map((candidate) => [
        candidate.id,
        {
          state: 'completed',
          answers: { link: { type: 'noul', noul: 0.9 }, anchor: { type: 'choice', choice: 'a0' } },
        },
      ]),
    );
    const result = projectLinks(
      { pages, candidates, policy: policy.internal_links, omitted_pages: 0 },
      decisions,
    );
    expect(result.recommendations).toHaveLength(policy.internal_links.max_anchor_reuse_per_target);
    expect(result.diagnostics.reasons.anchor_reuse).toBe(1);
  });
});

describe('internal link page selection', () => {
  let id = 0;
  const signal = (path: string, overrides: Partial<PageSignal> = {}): PageSignal => {
    id += 1;
    return {
      analysis_id: String(id),
      url: `https://shop.test${path}`,
      page_kind: 'product',
      indexable: true,
      inbound: 4,
      body_chars: 1000,
      search: null,
      ...overrides,
    };
  };

  it('excludes utility pages by reason and ranks search-visible, then orphan targets first', () => {
    const linked = signal('/linked/');
    const orphan = signal('/orphan/', { inbound: 0 });
    const searched = signal('/searched/', {
      search: { impressions: 40, position: 8, queries: [] },
    });
    const ranksTop = signal('/top/', { search: { impressions: 40, position: 1, queries: [] } });
    const { pages, counts } = selectLinkPages([
      linked,
      orphan,
      searched,
      ranksTop,
      signal('/cart'),
      signal('/en/contest/'),
      signal('/legal/privacy-policy/'),
      signal('/shoes?q=red'),
      signal('/stores/'),
      signal('/about/', { page_kind: 'trust_policy' }),
      signal('/thin/', { indexable: false, body_chars: 10 }),
    ]);
    expect(pages.map((page) => page.url)).toEqual([
      searched.url,
      orphan.url,
      linked.url,
      ranksTop.url,
    ]);
    expect(counts).toEqual({
      eligible: 11,
      selected: 4,
      excluded: {
        utility_cart: 1,
        utility_offer: 1,
        utility_legal: 1,
        utility_filter: 1,
        utility_store_locator: 1,
        excluded_kind: 1,
        no_link_role: 1,
      },
    });
  });

  it('fits locale quotas inside the limit so every kept locale is represented', () => {
    const rows = ['en', 'fr', 'de'].flatMap((locale) =>
      Array.from({ length: 4 }, (_, index) => signal(`/${locale}/p${index}/`)),
    );
    const { pages } = selectLinkPages(rows, 4);
    expect(pages).toHaveLength(4);
    expect(new Set(pages.map((page) => page.url.split('/')[3]))).toEqual(
      new Set(['en', 'fr', 'de']),
    );
  });

  it('keeps the page limit and spends it on locales large enough to link within', () => {
    const rows = [
      ...Array.from({ length: 100 }, (_, index) => signal(`/en/p${index}/`)),
      ...Array.from({ length: 60 }, (_, index) => signal(`/fr/p${index}/`)),
      ...Array.from({ length: 5 }, (_, index) => signal(`/de/p${index}/`)),
    ];
    const { pages, counts } = selectLinkPages(rows, 100);
    expect(pages).toHaveLength(100);
    expect(pages.some((page) => page.url.includes('/de/'))).toBe(false);
    expect(pages.filter((page) => page.url.includes('/fr/')).length).toBeGreaterThan(30);
    expect(counts.excluded).toEqual({ small_locale: 5, over_limit: 60 });
  });
});
