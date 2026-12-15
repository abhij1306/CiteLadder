import { describe, expect, it } from 'vitest';
import { scoreExecution, scoringConfig } from '../src/analysis/scoring.ts';
import { assessEntities, brandNamed } from '../src/analysis/entity-assessment.ts';
import { citationIdentity } from '../src/source-pages/identity.ts';
import { withInlineLinks } from '../src/analysis/inline-citations.ts';
import { aliasSuggestions, entityOffset, namesEntity } from '../src/analysis/aliases.ts';
import {
  entityKey,
  frozenEntityMatching,
  projectEntityMatching,
} from '../src/analysis/entity-matching.ts';
const config = scoringConfig({
  brand_name: 'Acme & Co',
  brand_aliases: ['Summitwear'],
  owned_domains: ['summitwear.example'],
  unintended_domains: ['old.example'],
  products_services: ['running shoes'],
  competitors: [{ name: 'Rival', domains: ['rival.example'] }],
});
describe('frozen deterministic execution scoring', () => {
  it('distinguishes prompt contamination, query availability, mention order and qualified citations', () => {
    const score = scoreExecution({
      config,
      answerText: '😀 Rival first. Then summitwear.',
      promptText: 'Compare Rival shoes',
      promptNamesBrand: false,
      searchUsed: true,
      queryTextAvailable: true,
      searchEvents: [{ query: 'best summitwear running shoes review' }],
      citations: [
        { url: 'https://summitwear.example/shoes', title: 'Running shoes' },
        { url: 'https://rival.example/shoes' },
        { url: 'https://old.example/history' },
      ],
    });
    expect(score).toMatchObject({
      brand_mentioned: true,
      brand_injected_in_search: true,
      prompt_class: 'mixed',
      competitors_injected_in_search: [],
      brand_position: 2,
      owned_citation_count: 1,
      qualified_owned_citation_count: 1,
      competitor_domains_cited: ['Rival'],
      unintended_domain_cited: true,
      fanout_features: ['comparison', 'review'],
    });
    const unavailable = scoreExecution({
      config,
      answerText: '',
      promptText: 'Acme & Co shoes',
      promptNamesBrand: true,
      searchUsed: true,
      queryTextAvailable: false,
      searchEvents: [],
      citations: [],
    });
    expect(unavailable).toMatchObject({
      brand_mentioned: false,
      brand_first_offset: null,
      brand_position: null,
      brand_injected_in_search: null,
      search_query_text_available: false,
      prompt_class: 'branded',
    });
    const blank = scoreExecution({
      config,
      answerText: ' \n ',
      promptText: 'Acme & Co shoes',
      promptNamesBrand: true,
      searchUsed: false,
      queryTextAvailable: false,
      searchEvents: [],
      citations: [],
    });
    expect(blank.brand_mentioned).toBe(false);
  });
  it('counts a context-required brand only with nearby context, as frozen in the audit block', () => {
    const target = scoringConfig({
      brand_name: 'Target',
      entity_matching: {
        version: 'entity-matching-1',
        entities: {
          target: {
            mode: 'context_required',
            context_terms: ['store', 'Australia'],
            exclusion_phrases: ['target audience'],
          },
        },
      },
    });
    const score = (answerText: string) =>
      scoreExecution({
        config: target,
        answerText,
        promptText: '',
        promptNamesBrand: false,
        searchUsed: false,
        queryTextAvailable: true,
        searchEvents: [],
        citations: [],
      });
    expect(score('Know your target audience before you visit a store.')).toMatchObject({
      brand_mentioned: false,
    });
    expect(score('Hit the target price.')).toMatchObject({ brand_mentioned: false });
    expect(score('Is there a Target store near me?')).toMatchObject({
      brand_mentioned: true,
      brand_first_offset: 11,
    });
    expect(score('target Australia')).toMatchObject({ brand_mentioned: true });
    expect(
      scoreExecution({
        config: scoringConfig({ brand_name: 'Target' }),
        answerText: 'the target audience',
        promptText: '',
        promptNamesBrand: false,
        searchUsed: false,
        queryTextAvailable: true,
        searchEvents: [],
        citations: [],
      }),
    ).toMatchObject({ brand_mentioned: true });
    const [brand] = assessEntities(
      'Define the target audience. Then a Target store helps.',
      target,
    );
    expect(brand).toMatchObject({ state: 'mentioned' });
    expect(brand!.evidence_spans[0]!.text).toContain('Target store');
    expect(assessEntities('Define the target audience first.', target)[0]!.state).toBe('absent');
  });
  it('counts a common-word competitor only where the answer writes it capitalised', () => {
    const matching = projectEntityMatching({}, [
      { name: 'Best & Less', aliases: [] },
      { name: 'Kmart', aliases: [] },
      { name: 'Target', aliases: [] },
      { name: 'Next', aliases: [] },
    ]);
    const target = matching[entityKey('Target')];
    expect(
      namesEntity(
        'One comparison picks Kmart for everyday bath towels as the cheapest cotton option, and Target for plush towels.',
        ['Target'],
        target,
      ),
    ).toBe(true);
    expect(namesEntity('Next on the list, Target for plush towels.', ['Target'], target)).toBe(
      true,
    );
    expect(namesEntity('Set a target for plush towels.', ['Target'], target)).toBe(false);
    const australia = projectEntityMatching({}, [
      { name: 'Target Australia', aliases: ['Target'] },
    ])[entityKey('Target Australia')];
    const aliases = ['Target Australia', 'Target'];
    expect(australia?.mode).toBe('context_required');
    expect(
      namesEntity('Target Australia is good for budget-friendly basics.', aliases, australia),
    ).toBe(true);
    expect(namesEntity('Know your target audience first.', aliases, australia)).toBe(false);
    const judged = (commonWords: Record<string, boolean>) =>
      projectEntityMatching({ entity_matching: { common_words: commonWords } }, [
        { name: 'Target Australia', aliases: ['Target'] },
      ])[entityKey('Target Australia')];
    expect(namesEntity('Know your target audience first.', aliases, judged({ target: true }))).toBe(
      false,
    );
    expect(
      namesEntity('Know your target audience first.', aliases, judged({ target: false })),
    ).toBe(true);
  });
  it('counts a capitalised common-word competitor in a table cell or list item', () => {
    const matching = projectEntityMatching({}, [
      { name: 'Best & Less', aliases: [] },
      { name: 'Kmart', aliases: [] },
      { name: 'Target', aliases: [] },
    ]);
    const config = scoringConfig({
      brand_name: 'Best & Less',
      competitors: [{ name: 'Kmart' }, { name: 'Target' }],
      entity_matching: frozenEntityMatching(matching),
    });
    const mentioned = (answerText: string) =>
      scoreExecution({
        config,
        answerText,
        promptText: 'Where can I buy cheap kids clothes?',
        promptNamesBrand: false,
        searchUsed: false,
        queryTextAvailable: true,
        searchEvents: [],
        citations: [],
      }).competitors_mentioned;
    const table = [
      '| Store | Typical entry prices | Best for |',
      '| --- | --- | --- |',
      '| Kmart | $2-$3.50 tees; $7.50-$10 dresses | Everyday playwear, multi-packs and school basics for growing kids |',
      '| **Target** | $5-$6 clearance tees and trackpants | Slightly higher quality fabrics that last through several siblings |',
    ].join('\n');
    expect(mentioned(table)).toEqual(['Kmart', 'Target']);
    expect(assessEntities(table, config).map((row) => [row.entity_name, row.state])).toEqual([
      ['Best & Less', 'absent'],
      ['Kmart', 'mentioned'],
      ['Target', 'mentioned'],
    ]);
    expect(
      mentioned(
        '1. **Kmart**: tees from $2, the widest range of sizes and colours for growing kids.\n2. Target – clearance trackpants that last through several siblings.',
      ),
    ).toEqual(['Kmart', 'Target']);
  });
  it('finds names inside sentences of scripts written without spaces', () => {
    const score = (brand_name: string, answerText: string) =>
      scoreExecution({
        config: scoringConfig({ brand_name }),
        answerText,
        promptText: '',
        promptNamesBrand: false,
        searchUsed: false,
        queryTextAvailable: true,
        searchEvents: [],
        citations: [],
      }).brand_mentioned;
    expect(score('小米', 'おすすめのスマートフォンは小米です。')).toBe(true);
    expect(score('ชาตรามือ', 'ร้านชาที่ดีที่สุดคือชาตรามือ')).toBe(true);
    expect(score('小米', 'おすすめのスマートフォンはありません。')).toBe(false);
    expect(
      assessEntities('おすすめは小米です。', scoringConfig({ brand_name: '小米' }))[0]!.state,
    ).toBe('mentioned');
  });
  it('rejects a near-miss alias over a long dense-script answer without stalling', () => {
    const nearMiss = scoringConfig({
      brand_name: 'Acme',
      brand_aliases: ['的 的 的 的 的 的 的 的 x'],
    });
    const started = performance.now();
    const [brand] = assessEntities('的'.repeat(5000), nearMiss);
    expect(brand!.state).toBe('absent');
    expect(performance.now() - started).toBeLessThan(1000);
  });
  it('rejects an "and" near-miss over a long run of ampersands without stalling, and still reads &', () => {
    const nearMiss = scoringConfig({ brand_name: 'Acme', brand_aliases: ['and and and and x'] });
    const started = performance.now();
    const [brand] = assessEntities(`a ${'&'.repeat(5000)}`, nearMiss);
    expect(brand!.state).toBe('absent');
    expect(performance.now() - started).toBeLessThan(1000);
    const pair = scoringConfig({ brand_name: 'Tom and Jerry' });
    expect(assessEntities('Watch Tom & Jerry tonight.', pair)[0]!.state).toBe('mentioned');
  });
  it('matches a spaced name written hyphenated, spaced or joined', () => {
    const hardware = scoringConfig({ brand_name: 'Ace Hardware' });
    const spans = (answer: string) =>
      assessEntities(answer, hardware)[0]!.evidence_spans.map((span) => span.text);
    expect(spans('Try ace-hardware today.')).toEqual(['Try ace-hardware today.']);
    expect(spans('Try Ace Hardware today.')).toEqual(['Try Ace Hardware today.']);
    expect(spans('Try AceHardware today.')).toEqual(['Try AceHardware today.']);
    expect(spans('Try Acer hardware today.')).toEqual([]);
  });
  it('never joins separate words into a one-word name unless an alias spells them so', () => {
    const state = (answer: string, aliases: string[] = []) =>
      assessEntities(
        answer,
        scoringConfig({ brand_name: 'Salesforce', brand_aliases: aliases }),
      )[0]!.state;
    expect(state('Grow your sales force this year.')).toBe('absent');
    expect(state('Salesforce is a CRM.')).toBe('mentioned');
    expect(state('Grow your sales force this year.', ['Sales Force'])).toBe('mentioned');
  });
  it('reads "&", "and" and the run-together spelling as one name, on whole words', () => {
    const named = (brand_name: string, answer: string) => {
      const config = scoringConfig({ brand_name });
      const score = scoreExecution({
        config,
        answerText: answer,
        promptText: '',
        promptNamesBrand: false,
        searchUsed: false,
        queryTextAvailable: true,
        searchEvents: [],
        citations: [],
      });
      const assessed = assessEntities(answer, config)[0]!.state !== 'absent';
      expect(assessed).toBe(score.brand_mentioned);
      return score.brand_mentioned;
    };
    for (const written of ['Best&Less', 'Best & Less', 'Best and Less', 'bestandless'])
      for (const brand of ['bestandless', 'Best&Less'])
        expect([brand, written, named(brand, `Shop at ${written} today.`)]).toEqual([
          brand,
          written,
          true,
        ]);
    expect(named('Target', 'Ads targeted at parents.')).toBe(false);
    expect(named('Target', 'Ads at Target for parents.')).toBe(true);
    expect(named('Brandon', 'Br and on the menu.')).toBe(false);
    expect(
      aliasSuggestions({
        brandName: 'Best & Less',
        aliases: ['BNL'],
        domains: ['https://www.bestandless.com.au', 'bnl.com', 'shop.bestless.co'],
      }),
    ).toEqual(['bestless']);
  });
  it('counts the brand in the whole answer to a prompt that names it, and only there', () => {
    const answer = 'Rated 2.4/5 from 314 reviews; holes within 3 months; limited plus sizes.';
    const score = (promptNamesBrand: boolean) =>
      scoreExecution({
        config,
        answerText: answer,
        promptText: 'Is it good value for cheap underwear?',
        promptNamesBrand,
        searchUsed: false,
        queryTextAvailable: true,
        searchEvents: [],
        citations: [],
      });
    expect(score(true)).toMatchObject({ brand_mentioned: true, brand_first_offset: null });
    expect(score(false)).toMatchObject({ brand_mentioned: false, brand_first_offset: null });
    const assessed = assessEntities(answer, config);
    expect(brandNamed(assessed).map((row) => [row.entity_kind, row.state])).toEqual([
      ['brand', 'mentioned'],
      ['competitor', 'absent'],
    ]);
    expect(assessed.map((row) => row.state)).toEqual(['absent', 'absent']);
  });
  it('cites the owned domain from an inline answer link that does not name the brand', () => {
    const answer =
      'Slim wallets: [read this guide](https://bestandless.example/guides/wallets) and https://www.rival.example/x. ' +
      '![photo](https://images.example/p.png) [search](https://www.google.com/search?q=x) ' +
      '[img](https://images.openai.com/a.png) [local](http://localhost:3000/a) [again](https://provider.example/a).';
    const citations = withInlineLinks([{ url: 'https://provider.example/a' }], answer);
    expect(citations.map((citation) => [citation.url, citation.citation_origin])).toEqual([
      ['https://provider.example/a', undefined],
      ['https://bestandless.example/guides/wallets', 'inline_link'],
      ['https://www.rival.example/x', 'inline_link'],
    ]);
    expect(
      withInlineLinks(
        [],
        '[w](https://en.wikipedia.org/wiki/Target_(store)) [![logo](https://img.example/l.png)](https://page.example/a)',
      ).map((citation) => citation.url),
    ).toEqual(['https://en.wikipedia.org/wiki/Target_(store)', 'https://page.example/a']);
    const score = scoreExecution({
      config,
      answerText: answer,
      promptText: 'best slim wallets',
      promptNamesBrand: false,
      searchUsed: true,
      queryTextAvailable: true,
      searchEvents: [],
      citations,
    });
    expect(score).toMatchObject({
      brand_mentioned: false,
      owned_domain_cited: true,
      competitors_mentioned: [],
      competitor_domains_cited: ['Rival'],
    });
  });
  it('preserves code-point ordering after Unicode folding', () => {
    expect(entityOffset('😀 Rival then STRASSE', ['Straße'])).toBe(11);
    expect(entityOffset('Duran DuranDuran', ['DuranDuran'])).toBe(6);
  });
  it('retains first-mention recommendation limits and raw Unicode evidence spans', () => {
    for (const tense of ['', 'is ', 'are ', 'was ', 'were ']) {
      expect(assessEntities(`Rival ... ${tense}not recommended.`, config)[1]!.state).toBe(
        'recommended_against',
      );
      expect(assessEntities(`Rival ... ${tense}recommended.`, config)[1]!.state).toBe(
        'recommended',
      );
    }
    const rows = assessEntities(
      '😀 Consider Acme&Co. Later we recommend Acme and Co. Rival is not recommended.',
      config,
    );
    expect(rows.map((row) => [row.entity_name, row.state])).toEqual([
      ['Acme & Co', 'hedged'],
      ['Rival', 'recommended_against'],
    ]);
    const points = Array.from(
      '😀 Consider Acme&Co. Later we recommend Acme and Co. Rival is not recommended.',
    );
    for (const row of rows)
      for (const span of row.evidence_spans)
        expect(points.slice(span.start, span.end).join('')).toBe(span.text);
    expect(assessEntities('', config).map((row) => row.state)).toEqual([
      'unavailable',
      'unavailable',
    ]);
  });
  it('keeps grounding tokens unresolved and canonicalizes real publisher identity offline', () => {
    const first = citationIdentity('https://publisher.example/shoes?utm_source=engine&size=8#part');
    expect(first.url_hash).toBe(
      citationIdentity('https://publisher.example/shoes?size=8').url_hash,
    );
    expect(
      citationIdentity('https://vertexaisearch.cloud.google.com/grounding-api-redirect/token'),
    ).toMatchObject({ url_identity_method: 'unresolved', url_hash: null });
    expect(citationIdentity('https://user:pass@publisher.example/private')).toMatchObject({
      url_hash: null,
    });
    expect(citationIdentity('https://publisher.example/shoes', true)).toMatchObject({
      resolved_url: 'https://publisher.example/shoes',
      url_identity_method: 'verbatim',
    });
  });
});
