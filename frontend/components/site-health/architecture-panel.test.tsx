import { http, HttpResponse } from 'msw';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vite-plus/test';

import { mswServer } from '@/test/msw-server';
import { renderWithProviders } from '@/test/render';
import { ArchitecturePanel as ScopedArchitecturePanel } from './architecture-panel';

const WORKSPACE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const CRAWL = '22222222-2222-4222-8222-222222222222';
const HOME = '33333333-3333-4333-8333-333333333333';
const BAGS = '44444444-4444-4444-8444-444444444444';
const BOOTS = '55555555-5555-4555-8555-555555555555';

function ArchitecturePanel(props: Readonly<{ projectId: string; crawlId?: string }>) {
  return <ScopedArchitecturePanel workspaceId={WORKSPACE} {...props} />;
}

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => mswServer.resetHandlers());
afterAll(() => mswServer.close());

function architecture(overrides: Record<string, unknown> = {}) {
  return {
    state: 'available',
    crawl_id: CRAWL,
    coverage_state: 'complete',
    page_count: 3,
    page_kinds: [
      {
        page_kind: 'product',
        page_count: 2,
        indexable_count: 2,
        indexable_checked_count: 2,
        orphan_count: 1,
      },
      {
        page_kind: 'homepage',
        page_count: 1,
        indexable_count: 1,
        indexable_checked_count: 1,
        orphan_count: 0,
      },
    ],
    nodes: [
      {
        site_url_id: HOME,
        url: 'https://acme.test/',
        title: 'Home',
        page_kind: 'homepage',
        parent_site_url_id: null,
        parent_source: 'unknown',
      },
      ...[
        [BAGS, 'https://acme.test/shop/bags'],
        [BOOTS, 'https://acme.test/shop/boots'],
      ].map(([siteUrlId, url]) => ({
        site_url_id: siteUrlId,
        url,
        title: 'Product',
        page_kind: 'product',
        parent_site_url_id: HOME,
        parent_source: 'breadcrumb',
      })),
    ],
    internal_linking: {
      internal_link_count: 8,
      content_link_count: 5,
      pages_with_incoming_count: 2,
      pages_with_incoming_percentage: 0.6667,
      orphan_page_count: 1,
      orphan_pages: [
        {
          site_url_id: BOOTS,
          url: 'https://acme.test/shop/boots',
          title: 'Boots',
          page_kind: 'product',
        },
      ],
    },
    architecture_formula_version: 'sh-architecture-1',
    limitations: [],
    coverage_reasons: [],
    ...overrides,
  };
}

function stubArchitecture(overrides: Record<string, unknown> = {}) {
  mswServer.use(
    http.get(`/api/v1/projects/${PROJECT}/site-health/architecture`, () =>
      HttpResponse.json(architecture(overrides)),
    ),
  );
}

describe('Architecture panel', () => {
  it('groups URLs by one page-kind term and shows persisted summaries', async () => {
    stubArchitecture();
    renderWithProviders(<ArchitecturePanel projectId={PROJECT} crawlId={CRAWL} />);

    expect(await screen.findByRole('heading', { name: 'Page kinds' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Observed hierarchy pages' })).toBeInTheDocument();
    expect(screen.getByText('66.7%')).toBeInTheDocument();
    expect(screen.getByText('5')).toBeInTheDocument();
    expect(screen.getByText('8 including menus')).toBeInTheDocument();
  });

  it('renders the parent hierarchy and relationship source', async () => {
    stubArchitecture();
    renderWithProviders(<ArchitecturePanel projectId={PROJECT} crawlId={CRAWL} />);

    const home = await screen.findByRole('link', { name: 'https://acme.test/' });
    const homeBranch = home.closest('li');
    expect(homeBranch).not.toBeNull();
    expect(
      within(homeBranch!).getByRole('link', { name: 'https://acme.test/shop/bags' }),
    ).toBeInTheDocument();
    expect(within(homeBranch!).getAllByText('Breadcrumb')).toHaveLength(2);
  });

  it('labels a parent source only where it differs from the URL path', async () => {
    const [home, bags, boots] = architecture().nodes;
    stubArchitecture({ nodes: [home, bags, { ...boots, parent_source: 'url_parent' }] });
    renderWithProviders(<ArchitecturePanel projectId={PROJECT} crawlId={CRAWL} />);

    const tree = await screen.findByRole('region', { name: 'Observed hierarchy pages' });
    const row = (url: string) => within(tree).getByRole('link', { name: url }).parentElement!;
    expect(row('https://acme.test/shop/bags')).toHaveTextContent('Breadcrumb');
    const bootsRow = row('https://acme.test/shop/boots');
    expect(bootsRow.textContent).toBe('/shop/bootsProduct');
    expect(row('https://acme.test/').textContent).toBe('/Homepage');
  });

  it('shows the first rows of a long hierarchy and expands the rest in place', async () => {
    const [home] = architecture().nodes;
    const pages = Array.from({ length: 11 }, (_, index) => ({
      ...home,
      site_url_id: `66666666-6666-4666-8666-${String(index).padStart(12, '0')}`,
      url: `https://acme.test/p/${String(index).padStart(2, '0')}`,
      page_kind: 'product',
      parent_site_url_id: HOME,
      parent_source: 'url_parent',
    }));
    stubArchitecture({ nodes: [home, ...pages] });
    renderWithProviders(<ArchitecturePanel projectId={PROJECT} crawlId={CRAWL} />);

    const tree = await screen.findByRole('region', { name: 'Observed hierarchy pages' });
    expect(within(tree).getAllByRole('link')).toHaveLength(10);
    expect(within(tree).queryByRole('link', { name: 'https://acme.test/p/10' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Show all 12' }));
    expect(within(tree).getAllByRole('link')).toHaveLength(12);
    expect(screen.queryByRole('button', { name: /Show all/ })).toBeNull();
  });

  it('reveals all URLs assigned to a page kind in the row it controls', async () => {
    stubArchitecture();
    renderWithProviders(<ArchitecturePanel projectId={PROJECT} crawlId={CRAWL} />);

    const productButton = await screen.findByRole('button', { name: 'Product' });
    expect(productButton).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(productButton);
    expect(productButton).toHaveAttribute('aria-expanded', 'true');
    const controlled = document.getElementById(productButton.getAttribute('aria-controls')!);
    const bags = within(controlled!).getByRole('link', { name: 'https://acme.test/shop/bags' });
    expect(bags).toHaveAttribute('href', `/site?tab=pages&site_page=${CRAWL}_${BAGS}`);
    expect(
      within(controlled!).getByRole('link', { name: 'https://acme.test/shop/boots' }),
    ).toBeInTheDocument();
  });

  it.each([
    [{ indexable_count: null, indexable_checked_count: 0 }, '—Not measured'],
    [{ indexable_count: 0, indexable_checked_count: 1 }, '0 / 1 checked'],
    [{ indexable_count: 1, indexable_checked_count: 2 }, '1 / 2'],
  ])('shows indexable pages %j as %s', async (counts, shown) => {
    const [product] = architecture().page_kinds;
    stubArchitecture({ page_kinds: [{ ...product, ...counts }] });
    renderWithProviders(<ArchitecturePanel projectId={PROJECT} crawlId={CRAWL} />);

    const table = await screen.findByRole('table', { name: 'Page kinds' });
    expect(within(table).getAllByRole('cell')[2]!.textContent).toBe(shown);
  });

  it('keeps an open page kind open when another one opens', async () => {
    stubArchitecture();
    renderWithProviders(<ArchitecturePanel projectId={PROJECT} crawlId={CRAWL} />);

    const table = await screen.findByRole('table', { name: 'Page kinds' });
    const kind = (name: RegExp) => within(table).getByRole('button', { name });
    await userEvent.click(kind(/product/iu));
    await userEvent.click(kind(/homepage/iu));
    expect(within(table).getByRole('link', { name: /shop\/bags/u })).toBeInTheDocument();
    expect(kind(/homepage/iu)).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(kind(/product/iu));
    expect(within(table).queryByRole('link', { name: /shop\/bags/u })).toBeNull();
  });

  it('states the orphan count in the linking summary and per kind, not a third time', async () => {
    stubArchitecture();
    renderWithProviders(<ArchitecturePanel projectId={PROJECT} crawlId={CRAWL} />);

    const table = await screen.findByRole('region', { name: 'Page kinds' });
    expect(within(table).getByRole('columnheader', { name: 'Orphaned' })).toBeInTheDocument();
    expect(screen.getAllByText('Orphaned pages')).toHaveLength(1);
  });

  it('reports the orphan count under partial coverage, scoped to what was crawled', async () => {
    stubArchitecture({ coverage_state: 'partial' });
    renderWithProviders(<ArchitecturePanel projectId={PROJECT} crawlId={CRAWL} />);

    expect(await screen.findByText('Partial coverage')).toBeInTheDocument();
    const orphans = screen.getAllByText('Orphaned pages')[0]!.closest('div');
    expect(within(orphans!).getByText('1')).toBeInTheDocument();
    expect(screen.queryByText(/withheld/i)).toBeNull();
    expect(screen.getAllByText('within this crawl').length).toBeGreaterThan(0);
  });

  it('renders an observed zero', async () => {
    stubArchitecture({
      internal_linking: {
        ...architecture().internal_linking,
        orphan_page_count: 0,
        orphan_pages: [],
      },
    });
    renderWithProviders(<ArchitecturePanel projectId={PROJECT} crawlId={CRAWL} />);

    const orphans = (await screen.findAllByText('Orphaned pages'))[0]!.closest('div');
    expect(within(orphans!).getByText('0')).toBeInTheDocument();
    expect(screen.queryByText(/withheld/i)).toBeNull();
  });

  it('names why coverage fell short instead of only that it did', async () => {
    stubArchitecture({
      coverage_state: 'unknown',
      coverage_reasons: ['url_map_failed', 'tracked_pages_below_site'],
    });
    renderWithProviders(<ArchitecturePanel projectId={PROJECT} crawlId={CRAWL} />);

    expect(await screen.findByText('Coverage unknown')).toBeInTheDocument();
    expect(screen.getByText(/the site map request failed/)).toBeInTheDocument();
    expect(screen.getByText(/the site lists more pages than the crawl tracks/)).toBeInTheDocument();
  });

  it('opens the pages the orphan count refers to from the count itself', async () => {
    stubArchitecture();
    renderWithProviders(<ArchitecturePanel projectId={PROJECT} crawlId={CRAWL} />);

    const orphanCount = await screen.findByRole('button', { name: 'View 1 orphaned page' });
    expect(screen.queryByText('Boots')).toBeNull();

    await userEvent.click(orphanCount);

    expect(await screen.findByText('Boots')).toBeInTheDocument();
  });

  it('explains when the persisted projection is unavailable', async () => {
    stubArchitecture({
      state: 'unavailable',
      crawl_id: null,
      coverage_state: 'unknown',
      page_count: 0,
      page_kinds: [],
      nodes: [],
      limitations: ['This crawl has no observed architecture yet.'],
    });
    renderWithProviders(<ArchitecturePanel projectId={PROJECT} crawlId={CRAWL} />);
    expect(
      await screen.findByRole('heading', { name: "Site architecture isn't available yet" }),
    ).toBeInTheDocument();
    expect(screen.getByText('This crawl has no observed architecture yet.')).toBeInTheDocument();
  });
});
