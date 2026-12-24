import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import { extractPageFacts, factSettings } from '../src/site-health/analysis/facts.ts';
import { extractFactsAsync, readSourcePageAsync } from '../src/site-health/analysis/off-thread.ts';
import { withVariantOffers } from '../src/site-health/analysis/product-schema.ts';
import { document, elements } from '../src/web-evidence/html.ts';

const facts = (html: string, url: string) =>
  extractPageFacts(Buffer.from(html), { finalUrl: url, contentType: 'text/html', statusCode: 200 });

describe('URLs a page declares resolve against its document base', () => {
  it('reads a relative canonical as the URL the base makes it', () => {
    const page = facts(
      '<html><head><base href="https://cdn.other.test/docs/"><link rel="canonical" href="post"></head><main><p>Text</p></main></html>',
      'https://example.test/blog/post',
    );
    expect(page.canonical_declarations).toEqual(['https://cdn.other.test/docs/post']);
    expect(page.canonical_url).toBe('https://cdn.other.test/docs/post');
    const empty = facts(
      '<link rel="canonical" href=" "><main><p>Text</p></main>',
      'https://e.test/a',
    );
    expect(empty.canonical_declarations).toEqual([]);
  });

  it('reads a relative microdata URL as the absolute URL the microdata model defines', () => {
    const page = facts(
      `<html><head><base href="https://acme.test/shop/"></head><body><main>
      <div itemscope itemtype="https://schema.org/Product">
        <span itemprop="name">Trail Shoe</span><link itemprop="url" href="trail-shoe">
      </div></main></body></html>`,
      'https://acme.test/products/trail-shoe',
    );
    const blocks = page.structured_data.blocks as { type: string; url: string }[];
    expect(blocks.map((block) => [block.type, block.url])).toEqual([
      ['Product', 'https://acme.test/shop/trail-shoe'],
    ]);
  });
});

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/site-health/${name}`, import.meta.url));
const pageFacts = JSON.parse(fixture('page-facts.json').toString()) as Record<string, object>;

describe('the facts of ordinary pages', () => {
  it.each(Object.keys(pageFacts))('reads %s as recorded', (name) => {
    const page = extractPageFacts(fixture(name), {
      finalUrl: 'https://shop.example/shop/trail-shoes',
      contentType: 'text/html',
      statusCode: 200,
    });
    expect(JSON.parse(JSON.stringify(page))).toMatchObject(pageFacts[name]!);
  });
});

function visitsPerElement(html: string) {
  const body = Buffer.from(`<html><body><main><h1>Widgets</h1>${html}</main></body></html>`);
  const root = document(body);
  const nodes = [...elements(root)];
  let visits = 0;
  for (const node of nodes) {
    for (const attr of node.attrs) {
      const { name } = attr;
      Object.defineProperty(attr, 'name', {
        get: () => {
          visits++;
          return name;
        },
      });
    }
    for (const key of ['childNodes', 'parentNode'] as const) {
      const value = node[key];
      Object.defineProperty(node, key, {
        get: () => {
          visits++;
          return value;
        },
      });
    }
  }
  const page = extractPageFacts(body, { finalUrl: 'https://example.test/a' }, undefined, root);
  expect(page.extraction.state).toBe('available');
  return visits / nodes.length;
}

const times = (count: number, part: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => part(index)).join('');
const nested = (depth: number, open: string, inner: string) => open.repeat(depth) + inner;

describe('the work one page can ask for', () => {
  it.each([
    [
      'nested labels',
      nested(
        600,
        '<div><label>',
        times(600, () => '<input>'),
      ),
    ],
    [
      'controls in a label with many attributes',
      `<label${times(1500, (index) => ` a${index}`)}>${times(750, () => '<input>')}${times(750, () => '<input type="radio" name="size">')}</label>`,
    ],
    ['many controls in one label', `<label>${times(1500, () => '<input>')}</label>`],
    [
      'unlabelled option controls',
      times(1500, (index) => `<input type="radio" name="n${index}" id="r${index}"><b></b>`),
    ],
    [
      'question headings without answers',
      times(50, () => '<div><h2>What is it?</h2></div>') +
        nested(
          300,
          '<div>',
          times(2000, () => '<i></i>'),
        ),
    ],
    [
      'nested containers',
      nested(
        1000,
        '<div>',
        times(1500, () => '<i></i>'),
      ),
    ],
    [
      'listings beside page controls',
      times(3, () => `<ul>${times(500, () => '<li><a href="/item">Item</a></li>')}</ul>`) +
        times(600, () => '<button name="sort">Sort</button>'),
    ],
    [
      'text below many levels',
      nested(
        1000,
        '<div>',
        times(1500, () => 'word<i></i>'),
      ),
    ],
    [
      'headings below many levels',
      nested(
        1000,
        '<div>',
        times(1500, () => '<h2>Word</h2>'),
      ),
    ],
    [
      'nested price elements without a price',
      nested(
        600,
        '<div class="price">',
        times(600, () => '<s>was</s> <b>now</b> '),
      ),
    ],
  ])('stays proportional to the page for %s', (_shape, html) => {
    expect(visitsPerElement(html)).toBeLessThan(400);
  });

  it('keeps a bounded list of distinct canonical declarations', () => {
    const links = times(500, (index) => `<link rel="canonical" href="/${index}">`);
    const page = facts(`<head>${links}</head><main><p>Text</p></main>`, 'https://example.test/a');
    expect(page.canonical_declarations).toHaveLength(16);
    expect(page.canonical_url).toBe('');
  });

  it('keeps names copied from structured data within the name limit', () => {
    const script = JSON.stringify({
      '@type': 'Product',
      ['k'.repeat(5000)]: [{ '@type': 'Offer' }, { '@type': 'Offer' }],
    });
    const page = facts(
      `<script type="application/ld+json">${script}</script><main><p>Text</p></main>`,
      'https://example.test/a',
    );
    const blocks = page.structured_data.blocks as { type: string; parent_property: string }[];
    expect(blocks.map((block) => block.parent_property.length)).toEqual([0, 256, 256]);
    expect(JSON.stringify(page.structured_data).length).toBeLessThan(20_000);
  });

  it('reads each distinct variant offer once', () => {
    const offer = { '@type': 'Offer', price: '12.00' };
    const variant = {
      offers: times(300, () => 'x')
        .split('')
        .map(() => ({ '@id': '#o' })),
    };
    const resolve = vi.fn((value: unknown) => {
      if (value === offer || value === variant) return value;
      return (value as { '@id'?: string } | undefined)?.['@id'] === '#v' ? variant : offer;
    });
    const group = {
      hasVariant: times(300, () => 'x')
        .split('')
        .map(() => ({ '@id': '#v' })),
    };
    expect(withVariantOffers(group, resolve).offers).toEqual([offer]);
    expect(resolve.mock.calls.length).toBeLessThan(1000);
  });

  it('reports page content as unavailable when reading it would take too much work', () => {
    const lists = times(600, () => '<ul class="list"></ul>');
    const controls = times(
      1000,
      () => `<button name="sort" title="${'x'.repeat(1000)}">Sort</button>`,
    );
    const page = facts(
      `<title>Lists</title><meta name="robots" content="noindex"><main>${lists}${controls}</main>`,
      'https://example.test/a',
    );
    expect(page.extraction).toMatchObject({ state: 'unavailable', reason: 'document_too_complex' });
    expect(page.title).toBe('Lists');
    expect(page.robots.noindex).toBe(true);
  });
});

describe('the time one page can take', () => {
  it.each([
    [
      'long labels that nearly match',
      `<main><h1>Shoes</h1><p>${'word '.repeat(200)}</p>
       <ul class="list" aria-label="${'a'.repeat(80_000)}b${'a'.repeat(80_000)}"></ul>
       <a rel="next" href="/2" aria-label="${'a'.repeat(320_000)}">Next</a></main>`,
    ],
    [
      'tables nested through their headers around a long text',
      `<main><p>Hi</p></main>${'<table><tr><th>'.repeat(50)}${'a '.repeat(250_000)}`,
    ],
  ])('stays far below the job limit for %s', async (_shape, html) => {
    const body = Buffer.from(html);
    const page = { finalUrl: 'https://example.test/a' };
    await extractFactsAsync(Buffer.from('<p>Ready</p>'), page, factSettings({}));
    vi.stubEnv('SITE_HEALTH_INTERPRETATION_JOB_TIMEOUT_SECONDS', '3');
    vi.stubEnv('SITE_HEALTH_INTERACTIVE_INTERPRETATION_TIMEOUT_SECONDS', '3');
    const facts = await extractFactsAsync(body, page, factSettings({}));
    expect(facts.extraction).toMatchObject({ state: 'available' });
    const read = await readSourcePageAsync({ body }, {});
    vi.unstubAllEnvs();
    expect(read.extracted.facts.table_headers[0]?.[0]?.slice(0, 5)).toBe(
      html.includes('<th>') ? 'a a a' : undefined,
    );
  });
});

describe('the interpretation thread pool', () => {
  it('moves the jobs queued behind an overrunning job to another thread', async () => {
    const delivery = { finalUrl: 'https://example.test/page', contentType: 'text/html' };
    const large = Buffer.from(`<main>${'<p>Long workshop notes.</p>'.repeat(50_000)}</main>`);
    const small = Buffer.from('<html><head><title>Queued</title></head><main><p>ok</p></main>');
    vi.stubEnv('SITE_HEALTH_INTERPRETATION_JOB_TIMEOUT_SECONDS', '0.001');
    const overrun = extractFactsAsync(large, delivery, factSettings({}));
    const queued = extractFactsAsync(small, delivery, factSettings({}));
    vi.unstubAllEnvs();
    await expect(overrun).rejects.toThrow('Page interpretation exceeded its time limit');
    expect((await queued).title).toBe('Queued');
  });
});
