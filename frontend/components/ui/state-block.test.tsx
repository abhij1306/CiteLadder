import { OneRefreshNotice, StaleNotice } from '@/components/ui/retained-read';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vite-plus/test';

import { ApiError } from '@/lib/api/errors';
import { createAppQueryClient } from '@/lib/api/query-client';

import { Button } from './button';
import { Section } from './section';
import { Masthead } from './masthead';
import { MastheadPrimary, PageEmptyOfferProvider } from './masthead-actions';
import { StateBlock, screenState } from './state-block';

type Coverage = Readonly<{ crawled_pages: number | null }>;
type MeasuredCoverage = Readonly<{ crawled_pages: number }>;

const isMeasured = (data: Coverage): data is MeasuredCoverage => data.crawled_pages !== null;

function CoverageScreen({ load }: Readonly<{ load: () => Promise<Coverage> }>) {
  const query = useQuery({ queryKey: ['coverage'], queryFn: load });
  const read = screenState(query, {
    subject: 'crawl coverage',
    shape: { kind: 'figures', count: 1 },
    hasMeasurement: isMeasured,
    notMeasured: { description: 'Coverage appears after the first crawl finishes.' },
  });
  if (read.kind === 'state') return <StateBlock {...read.state} />;
  return (
    <>
      <StaleNotice read={query} subject="crawl coverage" />
      <p>{`${read.data.crawled_pages} pages crawled`}</p>
    </>
  );
}

function inTurn(...outcomes: Array<() => Promise<Coverage>>) {
  let next = 0;
  return () => outcomes[next++]?.() ?? Promise.reject(new Error('No answer left'));
}

function renderScreen(load: () => Promise<Coverage>) {
  const client = createAppQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  render(
    <QueryClientProvider client={client}>
      <CoverageScreen load={load} />
    </QueryClientProvider>,
  );
  return client;
}

describe('screenState with StateBlock', () => {
  it('shows loading while the read is pending', async () => {
    renderScreen(() => new Promise<Coverage>(() => {}));

    expect(await screen.findByRole('status', { name: 'Loading crawl coverage…' })).toBeVisible();
  });

  it('keeps what it read when a refresh fails, until the server refuses it', async () => {
    const failing = (status: number) => () =>
      Promise.reject(new ApiError({ message: 'Refused', status, body: '' }));
    const client = renderScreen(
      inTurn(
        () => Promise.resolve({ crawled_pages: 12 }),
        failing(503),
        () => Promise.resolve({ crawled_pages: 13 }),
        failing(403),
        failing(503),
      ),
    );
    const refresh = () => act(() => client.refetchQueries({ queryKey: ['coverage'] }));
    expect(await screen.findByText('12 pages crawled')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();

    await refresh();
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't refresh crawl coverage");
    expect(screen.getByText('12 pages crawled')).toBeVisible();

    await refresh();
    expect(await screen.findByText('13 pages crawled')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();

    await refresh();
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load crawl coverage");
    expect(screen.queryByText('13 pages crawled')).toBeNull();

    await refresh();
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load crawl coverage");
    expect(screen.queryByText('13 pages crawled')).toBeNull();
  });

  it('shows one notice for a screen where several refreshes failed, and retries them all', async () => {
    const down = () => Promise.reject(new ApiError({ message: 'Down', status: 503, body: '' }));
    const reads = ['topics', 'prompts'].map((subject) => ({
      subject,
      load: vi.fn().mockResolvedValueOnce(1).mockImplementationOnce(down).mockResolvedValue(2),
    }));
    function Read({ subject, load }: (typeof reads)[number]) {
      const query = useQuery({ queryKey: [subject], queryFn: load });
      return (
        <>
          <StaleNotice read={query} subject={subject} />
          <p>{`${query.data} ${subject}`}</p>
        </>
      );
    }
    const client = createAppQueryClient();
    client.setDefaultOptions({ queries: { retry: false } });
    render(
      <QueryClientProvider client={client}>
        <OneRefreshNotice>
          {reads.map((read) => (
            <Read key={read.subject} {...read} />
          ))}
        </OneRefreshNotice>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('1 prompts')).toBeVisible();
    await act(() => client.refetchQueries());
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent("Couldn't refresh everything here"),
    );

    await userEvent.setup().click(screen.getByRole('button', { name: /retry|try again/i }));
    expect(await screen.findByText('2 topics')).toBeVisible();
    expect(await screen.findByText('2 prompts')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says what failed to load and retries exactly that read', async () => {
    const load = inTurn(
      () =>
        Promise.reject(
          new ApiError({
            message: 'Service unavailable',
            status: 503,
            body: '',
            requestId: 'request-7',
          }),
        ),
      () => Promise.resolve({ crawled_pages: 12 }),
    );
    const user = userEvent.setup();
    renderScreen(load);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      "Couldn't load crawl coverageThe request failed or timed out.Retry",
    );
    expect(screen.getByRole('button', { name: 'Copy reference' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('12 pages crawled')).toBeVisible();
  });

  it('says "No measurements yet", not zero, when the answer holds no measurement', async () => {
    renderScreen(() => Promise.resolve({ crawled_pages: null }));

    expect(await screen.findByRole('heading', { name: 'No measurements yet' })).toBeVisible();
    expect(screen.getByText('Coverage appears after the first crawl finishes.')).toBeVisible();
    expect(screen.queryByText(/pages crawled/)).not.toBeInTheDocument();
  });

  it('renders an observed zero as the measured value', async () => {
    renderScreen(() => Promise.resolve({ crawled_pages: 0 }));

    expect(await screen.findByText('0 pages crawled')).toBeVisible();
    expect(screen.queryByText('No measurements yet')).not.toBeInTheDocument();
  });
});

describe('StateBlock empty states', () => {
  it('names an empty read with a page-level heading by default and offers its action', () => {
    render(
      <StateBlock
        kind="empty"
        heading="No prompts yet"
        description="Add a prompt to start measuring."
        action={<button type="button">Add prompt</button>}
      />,
    );
    expect(screen.getByRole('heading', { level: 2, name: 'No prompts yet' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add prompt' })).toBeInTheDocument();
  });

  it('holds the view primary on the page, stepping the masthead primary down only while it shows', () => {
    const view = (state: ReactNode) => (
      <PageEmptyOfferProvider>
        <Masthead
          title="Prompts"
          actions={
            <MastheadPrimary>
              <Button variant="primary">Run audit</Button>
            </MastheadPrimary>
          }
        />
        {state}
      </PageEmptyOfferProvider>
    );
    const variant = (name: string) =>
      screen.getByRole('button', { name }).getAttribute('data-button-variant');
    const empty = (
      <StateBlock
        kind="empty"
        heading="No prompts yet"
        action={
          <>
            <Button>Add prompts</Button>
            <Button>Import</Button>
          </>
        }
      />
    );

    const { rerender } = render(view(empty));
    expect([variant('Add prompts'), variant('Import'), variant('Run audit')]).toEqual([
      'primary',
      'secondary',
      'secondary',
    ]);

    rerender(view(<Section>{empty}</Section>));
    expect([variant('Add prompts'), variant('Run audit')]).toEqual(['secondary', 'primary']);

    rerender(view(empty));
    expect(variant('Run audit')).toBe('secondary');
    rerender(view(<StateBlock kind="loading" />));
    expect(variant('Run audit')).toBe('primary');
    rerender(view(<StateBlock kind="empty" heading="No prompts yet" />));
    expect(variant('Run audit')).toBe('primary');
  });

  it("keeps the page's level inside a section that renders no title of its own", () => {
    render(
      <section>
        <StateBlock kind="empty" heading="No sources yet" />
      </section>,
    );
    expect(screen.getByRole('heading', { level: 2, name: 'No sources yet' })).toBeInTheDocument();
  });

  it("names a disabled action's reason as visible text the control is described by", () => {
    render(
      <StateBlock
        kind="empty"
        heading="Run your first site crawl"
        action={
          <button type="button" disabled aria-describedby="crawl-note">
            Run new crawl
          </button>
        }
        actionNote={{ id: 'crawl-note', text: "Your role can't start a crawl." }}
      />,
    );
    expect(screen.getByRole('button', { name: 'Run new crawl' })).toHaveAccessibleDescription(
      "Your role can't start a crawl.",
    );
    expect(screen.getByText("Your role can't start a crawl.")).toBeVisible();
  });

  it('offers to clear the filters when a filtered read matches nothing', async () => {
    let cleared = 0;
    const user = userEvent.setup();
    render(<StateBlock kind="filtered" onClear={() => (cleared += 1)} />);
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(cleared).toBe(1);
  });
});
