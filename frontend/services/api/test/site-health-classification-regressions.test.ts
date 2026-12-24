import { describe, expect, it } from 'vitest';
import { extractPageFacts } from '../src/site-health/analysis/facts.ts';
import { analyzePage } from '../src/site-health/analysis/analyze-page.ts';
import { createsIssue, type RuleEvaluation } from '../src/site-health/analysis/rules.ts';
import { isHomepagePath, routePageKind } from '../src/site-health/routes.ts';

const prose =
  'Teams can investigate website observations and compare practical improvements using a clear record of the evidence they collected during their review.';
const inspect = (html: string, path: string, sitemapKind: string | null = null) => {
  const facts = extractPageFacts(Buffer.from(html), {
    finalUrl: `https://example.test${path}`,
    contentType: 'text/html',
    statusCode: 200,
  });
  const result = analyzePage(facts, {
    sitemapMember: sitemapKind !== null,
    sitemapKind,
    siteFacts: null,
    auditTime: null,
  });
  const rules = new Map<string, RuleEvaluation>(
    result.evaluations.map((row) => [row.rule_id, row]),
  );
  return { facts, result, rules };
};
const grid = (prefix: string, wrapper = '') =>
  `<div class='collection-grid ${wrapper}'>${Array.from(
    { length: 9 },
    (_, index) =>
      `<article><h2><a href='/${prefix}-${index}'>Entry ${index}</a></h2><div class='prose'><p>${prose}</p></div></article>`,
  ).join('')}</div>`;

describe('page-purpose regression boundaries', () => {
  it.each([null, 'product'])(
    'leaves product checks unknown on a script-only shell whose purpose only the URL or sitemap (%s) suggests',
    (sitemapKind) => {
      const { rules } = inspect(
        `<!doctype html><html><head><title>Widget</title></head><body><script>(()=>{${'window.__app=window.__app||{};'.repeat(30)}})();</script><app-root></app-root><script src='main.js' type='module'></script></body></html>`,
        '/products/widget-story',
        sitemapKind,
      );
      expect(rules.get('technical.h1_present')!.reason_code).toBe('client_rendering_required');
      expect(rules.get('aeo.product_answer_facts')!.evidence.reason).toBe('page_kind_unconfirmed');
    },
  );

  it('reads a lone keyword only as the whole page name', () => {
    const kind = (title: string, path: string) =>
      inspect(
        `<title>${title}</title><main><h1>${title.split(' | ')[0]}</h1><p>${prose}</p></main>`,
        path,
      ).result.assessment.page_kind;
    expect(kind('FAQ | Acme', '/acme-info')).toBe('faq');
    expect(kind('Contact lenses | Acme', '/catalog/item-42')).not.toBe('about_contact');
  });

  it('reads a route through its server-page extension', () => {
    const kind = (path: string) => routePageKind(`https://example.test${path}`);
    expect([kind('/pricing.html'), kind('/faq.aspx'), kind('/index.php')]).toEqual([
      'pricing',
      'faq',
      'homepage',
    ]);
  });

  it('reads a bare compare section root as an index and its children as comparisons', () => {
    const kind = (path: string) => routePageKind(`https://example.test${path}`);
    expect([kind('/compare'), kind('/en/comparisons/'), kind('/compare/acme-and-other')]).toEqual([
      'editorial_index',
      'editorial_index',
      'comparison',
    ]);
  });

  it('treats language-region and script roots as homepages, not ordinary hyphenated paths', () => {
    for (const path of ['/en-in', '/es-419', '/zh-hant', '/pt_br'])
      expect(isHomepagePath(path), path).toBe(true);
    for (const path of ['/en-shop', '/my-blog', '/de-sale'])
      expect(isHomepagePath(path), path).toBe(false);
  });

  it.each(['currency', 'country', 'quantity', 'payment'])(
    'does not treat %s controls as product variants',
    (name) => {
      for (const [path, expected] of [
        ['/pricing', 'pricing'],
        ['/blog/review', 'article'],
      ]) {
        const { facts, result, rules } = inspect(
          `<main><h1>Page</h1><p>${prose}</p>
        <select name='${name}'><option>First</option><option>Second</option></select>
        <input type='radio' name='${name}' value='first'><input type='radio' name='${name}' value='second'>
        <a href='https://merchant.test/checkout'>Buy now</a></main>`,
          path!,
        );
        expect(facts.entity.product.has_variant_control).toBe(false);
        expect(result.assessment.page_kind).toBe(expected);
        expect(rules.get('aeo.product_answer_facts')!.outcome).toBe('not_applicable');
      }
    },
  );

  it('recognizes a variant from its associated label and retains real product classification', () => {
    const { facts, result } = inspect(
      `<main><h1>Shirt</h1><label for='choice'>Size</label>
      <select id='choice'><option>Small</option><option>Large</option></select><button>Add to cart</button></main>`,
      '/shirt',
    );
    expect(facts.entity.product.has_variant_control).toBe(true);
    expect(result.assessment.page_kind).toBe('product');
  });

  it.each([
    [
      '<label>Size<span><select><option>Small</option><option>Large</option></select></span></label>',
      'product',
    ],
    [
      "<label for='different'>Size<span><select id='choice'><option>Small</option><option>Large</option></select></span></label>",
      'other',
    ],
  ])("uses only the control's own implicit label through wrappers", (control, expected) => {
    const { result } = inspect(
      `<main><h1>Shirt</h1>${control}<button>Add to cart</button></main>`,
      '/shirt',
    );
    expect(result.assessment.page_kind).toBe(expected);
  });

  it.each(['/blog/notes/', '/blog/notes?utm_source=newsletter', '/blog/notes#section'])(
    'preserves article prose when its heading links to itself as %s',
    (href) => {
      const { facts } = inspect(
        `<main><h1>Research notes</h1><article><h2><a href='${href}'>Research notes</a></h2><p>${prose}</p></article></main>`,
        '/blog/notes',
      );
      expect(facts.authored_content).toBe(true);
      expect(facts.primary_content_text).toContain(prose);
    },
  );

  it('keeps meaningful query parameters when deciding whether a heading links to an excerpt', () => {
    const { facts } = inspect(
      `<main><h1>Research notes</h1><article><h2><a href='/blog/notes?article=another'>Other notes</a></h2><p>${prose}</p></article></main>`,
      '/blog/notes',
    );
    expect(facts.authored_content).toBe(false);
  });

  it.each(['', " role='main'"])(
    'retains the selected article region without a main wrapper%s',
    (attributes) => {
      const { facts } = inspect(
        `<body><h1>Latest posts</h1><article${attributes}><h2><a href='/blog/one'>Entry one</a></h2><div class='prose'><p>${prose}</p></div></article><article><h2><a href='/blog/two'>Entry two</a></h2><p>Another excerpt.</p></article></body>`,
        '/blog',
      );
      expect(facts.primary_content_text).toContain(prose);
      expect(facts.primary_heading_outline).toContainEqual({ level: 2, text: 'Entry one' });
    },
  );

  it.each([
    '<fieldset><legend>Size</legend>',
    "<div role='radiogroup' aria-label='Size'>",
    "<div role='radiogroup' aria-labelledby='variant-label'><span id='variant-label'>Size</span>",
  ])('recognizes a named radio group through %s', (opening) => {
    const closing = opening.startsWith('<fieldset') ? '</fieldset>' : '</div>';
    const { result } = inspect(
      `<main><h1>Shirt</h1>${opening}<input type='radio' name='choice' value='small'><input type='radio' name='choice' value='large'>${closing}<button>Add to cart</button></main>`,
      '/shirt',
    );
    expect(result.assessment.page_kind).toBe('product');
    const unrelated = inspect(
      `<main><h1>Shirt</h1><fieldset><legend>Size</legend></fieldset><input type='radio' name='choice' value='small'><input type='radio' name='choice' value='large'><button>Add to cart</button></main>`,
      '/shirt',
    );
    expect(unrelated.facts.entity.product.has_variant_control).toBe(false);
  });

  it.each([
    '/blog/page/2',
    '/en/blog/category/marketing',
    '/blog/tag/aeo/page/2',
    '/insights',
    '/resources',
    '/press',
  ])('keeps %s archives and featured excerpts out of article and commerce penalties', (path) => {
    const { facts, result, rules } = inspect(
      `<main><h1>Latest posts</h1>
        <article><h2><a href='/blog/featured'>Featured post</a></h2><p>${prose}</p></article>
        <section><p role='status'>9 results</p>${grid('story')}</section></main>`,
      path,
    );
    expect(result.assessment.page_kind).toBe('editorial_index');
    expect(facts.authored_content).toBe(false);
    expect(facts.primary_content_text).not.toContain(prose);
    for (const id of [
      'aeo.visible_attribution',
      'aeo.source_support_present',
      'aeo.content_date_present',
      'aeo.listing_item_facts',
    ])
      expect(createsIssue(rules.get(id)!), id).toBe(false);
  });

  it('excludes rich-text cards without stripping genuine article paragraphs with inline links', () => {
    const archive = inspect(`<main><h1>Posts</h1>${grid('post', 'prose')}</main>`, '/blog/page/2');
    expect(archive.facts.primary_content_text).not.toContain(prose);
    expect(archive.facts.authored_content).toBe(false);
    const article = inspect(
      `<main><h1>Research notes</h1><article><div class='prose'>${Array.from(
        { length: 3 },
        (_, index) =>
          `<p>${prose} According to <a href='https://source.test/${index}'>Source ${index}</a>.</p>`,
      ).join('')}</div></article></main>`,
      '/blog/research-notes',
    );
    expect(article.facts.primary_content_text).toContain(prose);
    expect(article.facts.authored_content).toBe(true);
    expect(article.rules.get('aeo.visible_attribution')!.outcome).toBe('missing');
  });

  it('does not infer authored content from a single featured excerpt on an unrecognized route', () => {
    const { facts, rules } = inspect(
      `<main><h1>Reading room</h1>
      <article><h2><a href='/blog/post'>Featured post</a></h2><p>${prose}</p></article></main>`,
      '/blog/reading-room',
    );
    expect(facts.authored_content).toBe(false);
    for (const id of [
      'aeo.visible_attribution',
      'aeo.source_support_present',
      'aeo.content_date_present',
    ]) {
      expect(rules.get(id)!.outcome).toBe('unknown');
      expect(createsIssue(rules.get(id)!)).toBe(false);
    }
  });

  it('takes the sitemap-declared kind over the path unless content structure contradicts it', () => {
    const path = '/Categories/Mens/Flannelette-Shirt/MN154_1648598_GREY';
    const thin = `<title>Flannelette Shirt</title><main><h1>Flannelette Shirt</h1><p>${prose}</p></main>`;
    const listing = `<main><h1>Shirts</h1><section><p role='status'>9 results</p>${grid('shirt')}</section></main>`;
    const assess = (html: string, kind: string | null) =>
      inspect(html, path, kind).result.assessment;
    expect(assess(thin, null)).toMatchObject({
      page_kind: 'category',
      evidence: { tier: 'route' },
    });
    expect(assess(thin, 'product')).toMatchObject({
      page_kind: 'product',
      evidence: { classified_by: 'sitemap_declaration', tier: 'declared', confidence: 'medium' },
    });
    const contradicted = assess(listing, 'product');
    expect(contradicted.page_kind).toBe('category');
    expect(contradicted.evidence.conflicts).toContainEqual(
      expect.objectContaining({ conflicting_page_kind: 'product', signal: 'sitemap_declaration' }),
    );
  });

  it('counts a visible price as the offer whether or not the page sells the product now', () => {
    const { rules } = inspect(
      `<main><h1>Widget</h1><p>$14.00</p><button>Notify me</button><p>${prose}</p></main>`,
      '/products/widget',
    );
    const answer = rules.get('aeo.product_answer_facts')!;
    expect(answer.evidence.atoms).toContainEqual(
      expect.objectContaining({ name: 'offer', outcome: 'satisfied' }),
    );
    expect(answer.evidence).toMatchObject({ public_sale: false, currency_observed: true });
  });

  it.each([
    ['/tops-%26-bras/a', '/tops-&-bras/a', 'satisfied'],
    ['/tops%2Fbras', '/tops/bras', 'missing'],
  ])('compares the sitemap URL %s with the canonical %s as %s', (path, canonical, outcome) => {
    const { rules } = inspect(
      `<link rel='canonical' href='${canonical}'><main><h1>Tops</h1><p>${prose}</p></main>`,
      path,
      'category',
    );
    expect(rules.get('technical.sitemap_canonical')!.outcome).toBe(outcome);
  });

  it('keeps a collection its sitemap and path agree on over a quick-buy box, not over one Product with a price', () => {
    const quickBuy = `<h1>Carbon</h1><p>${prose}</p><form action='/cart/add'><select name='size' aria-label='Size'><option>S</option><option>M</option></select><button>Add to cart</button></form>`;
    const product = `<script type='application/ld+json'>${JSON.stringify({
      '@type': 'Product',
      name: 'Carbon',
      offers: { '@type': 'Offer', price: '40', priceCurrency: 'USD' },
    })}</script>`;
    const kindOf = (html: string, path: string, kind: string | null) =>
      inspect(`<main>${html}</main>`, path, kind).result.assessment.page_kind;
    expect(kindOf(quickBuy, '/collections/carbon', 'category')).toBe('category');
    expect(kindOf(product + quickBuy, '/collections/carbon', 'category')).toBe('product');
    expect(kindOf(quickBuy, '/collections/carbon', null)).toBe('product');
    expect(kindOf(quickBuy, '/products/carbon', 'product')).toBe('product');
  });

  it.each([
    ['/pages/privacy-policy', '/cart', 'trust_policy'],
    ['/pages/about-us', '/en/basket/', 'about_contact'],
    ['/pages/about-us', 'basket?step=1', 'about_contact'],
    ['/pages/about-us', '/cart/add', 'product'],
  ])('reads %s with a form to %s as %s', (path, action, kind) => {
    const { result } = inspect(
      `<main><h1>Our shop</h1><p>${prose}</p><div data-sku='S1'></div>
        <form action='${action}' method='post'><button>Go</button></form></main>`,
      path,
    );
    expect(result.assessment.page_kind).toBe(kind);
  });

  it('reads item labels and targets from the bound collection without assuming product URL names', () => {
    const { facts, rules } = inspect(
      `<main><h1>Teapots</h1><section><p role='status'>9 results</p>${grid('minimalist-teapot')}</section></main>`,
      '/shop',
    );
    expect(rules.get('aeo.listing_answer_set')!.outcome).toBe('satisfied');
    const row = rules.get('aeo.listing_item_facts')!;
    expect(row.outcome).toBe('satisfied');
    expect(row.evidence.items).toContainEqual({
      title: 'Entry 0',
      url: 'https://example.test/minimalist-teapot-0',
    });
    const unnamed = inspect(
      `<main><h1>Teapots</h1><div class='collection-grid'>${Array.from(
        { length: 9 },
        (_, index) => `<div><a href='/item-${index}'><img src='/image.png' alt=''></a></div>`,
      ).join('')}</div></main>`,
      '/shop',
    );
    expect(unnamed.rules.get('aeo.listing_item_facts')!.outcome).toBe('missing');
    const withoutItems = analyzePage(
      {
        ...facts,
        entity: {
          ...facts.entity,
          listing: {
            ...facts.entity.listing,
            collection_evidence: { ...facts.entity.listing.collection_evidence, items: undefined },
          },
        },
      },
      { sitemapMember: false, siteFacts: null, auditTime: null },
    );
    expect(
      withoutItems.evaluations.find((row) => row.rule_id === 'aeo.listing_item_facts')!.outcome,
    ).toBe('unknown');
  });

  it.each(['/item-', '/products/item-'])(
    'does not accept generic card CTAs as item names on %s URLs',
    (prefix) => {
      const body = (name: string) =>
        `<main><h1>Teapots</h1><section><p role='status'>9 results</p><div class='collection-grid'>${Array.from(
          { length: 9 },
          (_, index) => `<div><a href='${prefix}${index}'>${name}</a></div>`,
        ).join('')}</div></section></main>`;
      expect(
        inspect(body('View product'), '/shop').rules.get('aeo.listing_item_facts')!.outcome,
      ).toBe('missing');
      expect(
        inspect(body('Minimalist teapot'), '/shop').rules.get('aeo.listing_item_facts')!.outcome,
      ).toBe('satisfied');
    },
  );

  it.each([
    "aria-label='Minimalist teapot'><svg aria-hidden='true'></svg>",
    '><svg><title>Minimalist teapot</title></svg>',
  ])('reads an icon link item name from %s', (link) => {
    const { rules } = inspect(
      `<main><h1>Teapots</h1><section><p role='status'>9 results</p><div class='collection-grid'>${Array.from(
        { length: 9 },
        (_, index) => `<div><a href='/teapot-${index}' ${link}</a></div>`,
      ).join('')}</div></section></main>`,
      '/shop',
    );
    const row = rules.get('aeo.listing_item_facts')!;
    expect(row.outcome).toBe('satisfied');
    expect(row.evidence.items).toContainEqual({
      title: 'Minimalist teapot',
      url: 'https://example.test/teapot-0',
    });
  });

  it('requires confirmed empty collection evidence and preserves contradictory or unavailable items', () => {
    const { facts } = inspect(
      `<main><h1>Teapots</h1><section><p role='status'>9 results</p>${grid('teapot')}</section></main>`,
      '/shop',
    );
    const listing = facts.entity.listing;
    const collection = listing.collection_evidence;
    for (const [container, items, outcome, reason] of [
      [{ tag: 'div', item_count: 0 }, [], 'not_applicable', 'explicit_empty_collection'],
      [{ tag: 'div', item_count: 9 }, [], 'unknown', 'conflicting_empty_collection'],
      [{ tag: 'div', item_count: 9 }, undefined, 'unknown', 'conflicting_empty_collection'],
      [{ tag: 'div', item_count: 0 }, collection.items, 'unknown', 'conflicting_empty_collection'],
      [{}, undefined, 'unknown', 'empty_collection_unconfirmed'],
    ] as const) {
      const result = analyzePage(
        {
          ...facts,
          commerce: { product_cards: [] },
          entity: {
            ...facts.entity,
            listing: {
              ...listing,
              has_empty_state: true,
              collection_evidence: { ...collection, container, items },
            },
          },
        },
        { sitemapMember: false, siteFacts: null, auditTime: null },
      );
      const row: RuleEvaluation = result.evaluations.find(
        (item) => item.rule_id === 'aeo.listing_item_facts',
      )!;
      expect(row.outcome).toBe(outcome);
      expect(row.evidence.reason).toBe(reason);
      expect(createsIssue(row)).toBe(false);
    }
  });

  it.each(['Acme Inc.', 'Acme GmbH', 'Acme Private Limited'])(
    'matches company suffixes in %s without accepting another organization',
    (name) => {
      const schema = (organization: string) => `<head><title>Acme | Widgets for modern teams</title>
      <script type='application/ld+json'>${JSON.stringify({ '@context': 'https://schema.org', '@type': 'Organization', name: organization, url: 'https://example.test/' })}</script></head>
      <body><main><h1>Acme</h1></main></body>`;
      expect(inspect(schema(name), '/').rules.get('aeo.schema_matches_content')!.outcome).toBe(
        'satisfied',
      );
      expect(
        inspect(schema('Other Inc.'), '/').rules.get('aeo.schema_matches_content')!.outcome,
      ).toBe('missing');
    },
  );

  it('does not report missing inline answers on an FAQ index but still detects unanswered observed questions', () => {
    const index = inspect(
      `<main><h1>Help center</h1><ul><li><a href='/help/returns'>How do returns work?</a></li></ul></main>`,
      '/faq',
    );
    for (const id of ['aeo.answer_first', 'aeo.question_headings']) {
      expect(index.rules.get(id)!.outcome).toBe('unknown');
      expect(createsIssue(index.rules.get(id)!)).toBe(false);
    }
    const unanswered = inspect('<main><h1>FAQ</h1><h2>How do returns work?</h2></main>', '/faq');
    expect(unanswered.rules.get('aeo.answer_first')!.outcome).toBe('missing');
  });
});
