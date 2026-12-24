import { useQuery } from '@tanstack/react-query';
import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { typeSlices, type SeriesData } from '@/lib/visibility/sources';
import { renderWithProviders } from '@/test/render';
import { TypesCard, UsageCard } from './source-charts';

function Plot({ data }: Readonly<{ data: SeriesData }>) {
  const query = useQuery({
    queryKey: ['test-source-series', data],
    queryFn: async () => data,
    initialData: data,
  });
  return <UsageCard dimension="domain" query={query} />;
}

function points(shares: readonly (number | null)[], buckets: readonly string[]) {
  return shares.map((share, index) => ({ at: buckets[index] ?? '', responses: 1, share }));
}

function line(key: string, shares: readonly (number | null)[], buckets: readonly string[]) {
  return {
    key,
    owned: key === 'own.test',
    named: true,
    citations: 1,
    points: points(shares, buckets),
  };
}

const usageTable = () => screen.getByRole('table', { name: 'Source usage by domain' });
const cellsOf = (table: HTMLElement, name: string) =>
  within(within(table).getByRole('rowheader', { name }).closest('tr')!)
    .getAllByRole('cell')
    .map((cell) => cell.textContent);
const typeRows = (name: string) =>
  within(screen.getByRole('table', { name }))
    .getAllByRole('row')
    .slice(1)
    .map((row) => [...row.children].map((cell) => cell.textContent).join(' '));

afterEach(() => vi.unstubAllEnvs());

describe('Source usage chart', () => {
  it('preserves calendar dates in a UTC-negative timezone and passes invalid labels through', () => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    const buckets = ['2026-01-15T00:00:00Z', '2026-01-16', 'invalid'];
    renderWithProviders(
      <Plot
        data={{
          dimension: 'domain',
          granularity: 'day',
          buckets,
          bucket_responses: buckets.map(() => 2),
          series: [line('example.test', [0.5], buckets)],
          other: null,
        }}
      />,
    );
    const headers = within(usageTable())
      .getAllByRole('columnheader')
      .map((cell) => cell.textContent);
    expect(headers).toEqual(['Series', 'Jan 15', 'Jan 16', 'invalid']);
  });

  it('draws the measured Other line for the sources it does not name, never a sum of their shares', () => {
    const buckets = ['2026-01-15', '2026-01-16', '2026-01-17'];
    renderWithProviders(
      <Plot
        data={{
          dimension: 'domain',
          granularity: 'day',
          buckets,
          bucket_responses: buckets.map(() => 2),
          series: [
            line('a.test', [0.5, 0.4, null], buckets),
            line('b.test', [0.3, 0.2, null], buckets),
            line('c.test', [0.2, 0, null], buckets),
            { ...line('d.test', [0.6, 0.05, null], buckets), named: false },
            { ...line('e.test', [0.6, 0.05, null], buckets), named: false },
          ],
          other: points([0.75, 0, null], buckets),
        }}
      />,
    );
    const table = usageTable();
    expect(
      within(table)
        .getAllByRole('rowheader')
        .map((cell) => cell.textContent),
    ).toEqual(['a.test', 'b.test', 'c.test', 'Other']);
    expect(cellsOf(table, 'c.test')).toEqual(['20.0%', '0.0%', 'Not measured']);
    expect(cellsOf(table, 'Other')).toEqual(['75.0%', '0.0%', 'Not measured']);
  });

  it('keeps four sources as four named lines', () => {
    const buckets = ['2026-01-15'];
    renderWithProviders(
      <Plot
        data={{
          dimension: 'domain',
          granularity: 'day',
          buckets,
          bucket_responses: buckets.map(() => 2),
          series: ['a.test', 'b.test', 'c.test', 'd.test'].map((key) => line(key, [0.1], buckets)),
          other: null,
        }}
      />,
    );
    expect(
      within(usageTable())
        .getAllByRole('rowheader')
        .map((cell) => cell.textContent),
    ).toEqual(['a.test', 'b.test', 'c.test', 'd.test']);
  });

  it('leads with your own source in your colour, even when it ranks last', () => {
    const buckets = ['2026-01-15', '2026-01-16'];
    const shares = { 'a.test': 0.5, 'b.test': 0.4, 'c.test': 0.3, 'd.test': 0.2, 'own.test': 0.1 };
    const { container } = renderWithProviders(
      <Plot
        data={{
          dimension: 'domain',
          granularity: 'day',
          buckets,
          bucket_responses: buckets.map(() => 10),
          series: Object.entries(shares).map(([key, share]) => ({
            ...line(key, [share, share], buckets),
            named: key !== 'c.test' && key !== 'd.test',
          })),
          other: points([0.4, 0.4], buckets),
        }}
      />,
    );
    expect(
      within(usageTable())
        .getAllByRole('rowheader')
        .map((cell) => cell.textContent),
    ).toEqual(['own.test', 'a.test', 'b.test', 'Other']);
    expect(cellsOf(usageTable(), 'own.test')).toEqual(['10.0%', '10.0%']);
    expect(container.querySelector('[data-trend-point="you"]')).toBeInTheDocument();
    expect(screen.queryByText(/sources not drawn: unknown/u)).toBeNull();
  });

  it('says what is unknown when the API sends neither your source nor the measured Other', () => {
    const buckets = ['2026-01-15'];
    const { container } = renderWithProviders(
      <Plot
        data={{
          dimension: 'domain',
          granularity: 'day',
          buckets,
          bucket_responses: [2],
          series: ['a.test', 'b.test', 'c.test', 'd.test', 'e.test'].map((key) => ({
            key,
            citations: 1,
            points: points([0.5], buckets),
          })),
        }}
      />,
    );
    expect(
      within(usageTable())
        .getAllByRole('rowheader')
        .map((cell) => cell.textContent),
    ).toEqual(['a.test', 'b.test', 'c.test', 'd.test']);
    expect(
      screen.getByText('Your own source and the share of sources not drawn: unknown'),
    ).toBeInTheDocument();
    expect(container.querySelector('[data-trend-point="you"]')).not.toBeInTheDocument();
  });

  it('gives no source your colour when none is yours', () => {
    const buckets = ['2026-01-15', '2026-01-16'];
    const { container } = renderWithProviders(
      <Plot
        data={{
          dimension: 'domain',
          granularity: 'day',
          buckets,
          bucket_responses: [2, 2],
          series: ['a.test', 'b.test'].map((key) => line(key, [0.5, 0.5], buckets)),
          other: null,
        }}
      />,
    );
    expect(container.querySelector('[data-trend-point="rival-1"]')).toBeInTheDocument();
    expect(container.querySelector('[data-trend-point="you"]')).not.toBeInTheDocument();
  });
});

function Types({ totals, total }: Readonly<{ totals: Record<string, number>; total: number }>) {
  const query = useQuery({
    queryKey: ['test-source-types', totals],
    queryFn: async () => totals,
    initialData: totals,
  });
  return <TypesCard slices={typeSlices(totals, 'domain')} total={total} query={query} />;
}

it.each([
  [{ brand_owned: 10, unresolved: 90 }, true],
  [{ brand_owned: 10, other_third_party: 90 }, false],
])('explains a lone Other type unless it is Other itself: %j', (totals, explained) => {
  renderWithProviders(<Types totals={totals} total={100} />);
  expect(screen.queryAllByText(/(?:Unresolved|Other) 90$/u).length > 0).toBe(explained);
});

it('names charted pages by host and page, not by a shared start', () => {
  const buckets = ['2026-01-15'];
  const page = 'https://www.example.test/guides/2026/best-minimalist-things';
  renderWithProviders(
    <Plot
      data={{
        dimension: 'url',
        granularity: 'day',
        buckets,
        bucket_responses: [2],
        series: [line(page, [0.5], buckets)],
        other: null,
      }}
    />,
  );
  const shown = screen.getByTitle(page);
  expect([...shown.children].map((part) => part.textContent)).toEqual([
    'example.test/guides/2026',
    '/best-minimalist-things',
  ]);
});

describe('Source types card', () => {
  it('puts your own domains first, then the largest types, and folds the rest into Other', () => {
    renderWithProviders(
      <Types
        totals={{
          brand_owned: 10,
          competitor_owned: 20,
          review_marketplace: 5,
          editorial_third_party: 40,
          community: 15,
          other_third_party: 10,
        }}
        total={100}
      />,
    );
    expect(typeRows('Source types: 100 citations')).toEqual([
      'You 10.0% 10',
      'Editorial 40.0% 40',
      'Competitor 20.0% 20',
      'Other 30.0% 30',
    ]);
    expect(screen.getByText('Other: UGC 15 · Reviews 5 · Other 10')).toBeInTheDocument();
  });

  it('shares citations that belong to no type as an unclassified remainder of the declared total', () => {
    renderWithProviders(<Types totals={{ brand_owned: 30, community: 30 }} total={80} />);
    expect(typeRows('Source types: 80 citations')).toEqual([
      'You 37.5% 30',
      'UGC 37.5% 30',
      'Unclassified 25.0% 20',
    ]);
  });

  it('says the selection holds no citations instead of drawing an empty donut', () => {
    renderWithProviders(<Types totals={{}} total={0} />);
    expect(screen.getByText('No citations in this selection.')).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: /^Source types/ })).not.toBeInTheDocument();
  });
});
