import { describe, expect, it } from 'vitest';

import {
  aliasSuggestions,
  countedMatches,
  normalizeText,
  withoutAliases,
} from '../src/analysis/aliases.ts';
import { answerLinks } from '../src/analysis/answer-links.ts';
import { domainIn, domainMatches } from '../src/analysis/domains.ts';
import { phraseCover, phrasesOf } from '../src/analysis/phrase-cover.ts';
import { indexWords } from '../src/analysis/word-index.ts';
import { isTracked } from '../src/perception/untracked-names.ts';
import { policy } from '../src/config.ts';

function counted<T>(items: readonly T[]) {
  const reads = { count: 0 };
  const list = new Proxy(items, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/u.test(key)) reads.count += 1;
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  return { list, reads };
}

const found = (aliases: string[], text: string) =>
  countedMatches(aliases, text).map(({ index, end, offset }) => [index, end, offset]);

describe('names in an answer', () => {
  it.each([
    [
      'HubSpot, Hub Spot and hubspot',
      ['Hub Spot'],
      [
        [0, 7, 0],
        [9, 17, 8],
        [22, 29, 21],
      ],
    ],
    [
      'Best&Less or bestandless',
      ['Best & Less'],
      [
        [0, 9, 0],
        [13, 24, 17],
      ],
    ],
    [
      'Zoho CRM Plus beats Zoho',
      ['Zoho', 'Zoho CRM Plus'],
      [
        [0, 13, 0],
        [20, 24, 20],
      ],
    ],
    [
      '東京ガスと東京電力',
      ['東京ガス', '東京電力'],
      [
        [0, 4, 0],
        [5, 9, 8],
      ],
    ],
    ['See [Acme](https://acme.com/acme) or acme.com/acme', ['Acme'], [[5, 9, 4]]],
    ['Br and on the menu', ['Brandon'], []],
    ['Ça va? CA VA!', ['ça va'], [[0, 5, 0]]],
  ])('finds the longest name at each word of %s', (text, aliases, spans) => {
    expect(found(aliases, text)).toEqual(spans);
  });

  it('masks a name with or without its connector', () => {
    const text = normalizeText('Best & Less Best Less review of Bestandless');
    expect(withoutAliases(text, ['Best and Less'])).toBe('review of');
  });

  it('reads each alias once however many texts it is matched against', () => {
    const { list, reads } = counted(['Acme', 'Acme Labs', 'andandandandand']);
    for (let at = 0; at < 50; at++) countedMatches(list, `Answer ${at} names Acme Labs`);
    expect(reads.count).toBe(3);
  });

  it('matches chained connectors against a long page', () => {
    const aliases = Array.from({ length: 50 }, (_, at) => 'and'.repeat(85 - at));
    expect(found(aliases, 'and '.repeat(60_000))).toEqual([]);
    expect(found(['and'.repeat(85)], `${'and'.repeat(84)}and`)).toEqual([[0, 255, 0]]);
  });

  it('suggests an alias from a bounded number of domains', () => {
    const max = policy.audits.analysis.alias_suggestion_domains_max;
    const { list, reads } = counted(Array.from({ length: max * 3 }, (_, at) => `site${at}.com`));
    const suggestions = aliasSuggestions({ brandName: 'Site 1', aliases: [], domains: list });
    expect(suggestions).toHaveLength(max - 1);
    expect(reads.count).toBe(max);
  });
});

describe('a one-word name written with spaces', () => {
  const rule = {
    mode: 'context_required' as const,
    common_word: true,
    context_terms: [],
    exclusion_phrases: ['Example Store Awards'],
  };
  const texts = (names: string[], text: string) =>
    countedMatches(names, text, rule).map((match) => match.text);

  it.each([
    ['examplestore', 'Try The Example Store for boots.', ['Example Store']],
    ['theexamplestore', 'Try The Example Store for boots.', ['The Example Store']],
    ['theexamplestore', 'Try Example Store for boots.', ['Example Store']],
    ['examplestore', 'Any example store will do.', []],
    ['examplestore', 'Example store of the week.', []],
    ['examplestore', 'A good Example. Store it dry.', []],
    ['examplestore', 'They won the Example Store Awards.', []],
    ['examplestore', 'The Example Storefront opened.', []],
    ['bestbuy', 'The best buy is the cheap one.', []],
  ])('reads %s in %j as %j', (name, text, found) => {
    expect(texts([name], text)).toEqual(found);
  });

  it('keeps a shorter alias that an ordinary phrase starts with', () => {
    expect(texts(['examplestore', 'Example'], 'Shop at Example store now.')).toEqual(['Example']);
  });

  it('counts a mention once when the spaced name is also an alias', () => {
    expect(texts(['examplestore', 'The Example Store'], 'The Example Store ships.')).toEqual([
      'The Example Store',
    ]);
  });

  it('needs the context a saved rule asks for', () => {
    const near = { ...rule, context_terms: ['boots'] };
    expect(countedMatches(['examplestore'], 'Example Store sells boots.', near)).toHaveLength(1);
    expect(countedMatches(['examplestore'], 'Example Store sells hats.', near)).toEqual([]);
  });

  it('suggests only a written name that is the configured one', () => {
    expect(
      aliasSuggestions({
        brandName: 'examplestore',
        aliases: [],
        domains: ['https://examplestore.com'],
        written: ['The Example Store', 'Example Store Outlet', 'examplestore', 'The Example Store'],
      }),
    ).toEqual(['The Example Store']);
  });
});

describe('links in a text', () => {
  it('trims punctuation and keeps the outer link', () => {
    expect(
      answerLinks('Go to https://acme.com/a..., [x](https://b.co/c) or d.io/https://e.io/f!').map(
        ({ url, kind }) => [url, kind],
      ),
    ).toEqual([
      ['https://acme.com/a', 'bare'],
      ['https://b.co/c', 'markdown'],
      ['d.io/https://e.io/f', 'host_path'],
      ['https://e.io/f', 'bare'],
    ]);
  });

  it('reads a page of links and a URL of punctuation', () => {
    expect(answerLinks('foo.co/a '.repeat(40_000))).toHaveLength(40_000);
    const url = `https://acme.com/${'.'.repeat(390_000)}a`;
    expect(answerLinks(url)[0]?.url).toBe(url);
  });
});

describe('a name with exclusion and context phrases', () => {
  const rule = {
    mode: 'context_required' as const,
    common_word: false,
    context_terms: ['running shoes'],
    exclusion_phrases: ['target audience', 'on target'],
  };
  const near = (words: number) => `Target ${'x '.repeat(words)}running shoes`;

  it.each([
    ['Target sells running shoes', 1],
    ['running shoes at Target', 1],
    ['the target audience for running shoes', 0],
    ['running shoes on target, or Target', 1],
    ['Target', 0],
    [near(10), 1],
    [near(11), 0],
  ])('counts %j %i times', (text, times) => {
    expect(countedMatches(['Target'], text, rule)).toHaveLength(times);
  });

  it('reads the text once however many names are checked', () => {
    const text = indexWords(Array.from({ length: 2_000 }, () => 'acme'));
    const { list: words, reads } = counted(text.words);
    const phrases = phrasesOf([
      ['acme', 'acme', 'shop'],
      ['acme', 'acme'],
    ]);
    const cover = phraseCover({ ...text, words }, phrases);
    const indexed = reads.count;
    expect(indexed).toBeLessThan(5 * words.length);
    const spans = text.words.map((_, start) => ({ start, end: start + 1 }));
    expect(spans.filter((span) => cover?.covers(span))).toHaveLength(2_000);
    expect(spans.filter((span) => cover?.near(span, 12))).toHaveLength(2_000);
    expect(reads.count).toBe(indexed);
  });
});

describe('a host in a domain list', () => {
  const targets = [
    'acme.com',
    'https://www.Shop.acme.co.uk/path',
    ' ',
    'not a host',
    7,
    '.dot.io.',
  ];

  it.each([
    'acme.com',
    'www.acme.com',
    'blog.acme.com',
    'notacme.com',
    'com',
    'acme.co.uk',
    'eu.shop.acme.co.uk',
    'https://dot.io/x',
    '',
    'a..acme.com',
  ])('agrees with one comparison per target for %j', (host) => {
    expect(domainIn(host, targets)).toBe(targets.some((target) => domainMatches(host, target)));
  });

  it('reads the list once however many hosts are looked up', () => {
    const { list, reads } = counted(Array.from({ length: 500 }, (_, at) => `site${at}.com`));
    const hits = Array.from({ length: 100 }, (_, at) => domainIn(`www.site${at * 10}.com`, list));
    expect(hits.filter(Boolean)).toHaveLength(50);
    expect(reads.count).toBe(500);
  });
});

describe('a name checked against tracked businesses', () => {
  it('reads their names once however many candidates are checked', () => {
    const { list: aliases, reads } = counted(['Acme', 'Acme Corp', 'Globex Tools']);
    const tracked = [{ name: 'Acme Inc', aliases }];
    isTracked('Umbrella', tracked);
    const compiled = reads.count;
    const candidates = ['acme corp', 'Globex Tools', 'Initech', 'Corp', 'My Acme Shop'];
    expect(candidates.map((name) => isTracked(name, tracked))).toEqual([
      true,
      true,
      false,
      true,
      true,
    ]);
    expect(reads.count).toBe(compiled);
  });
});
