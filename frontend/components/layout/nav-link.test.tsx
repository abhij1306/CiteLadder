import { fireEvent, render, screen } from '@testing-library/react';
import { ListChecks } from '@/lib/icons';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { NavLink } from './nav-link';

vi.mock('./open-action-count', () => ({
  OpenActionCount: () => {
    throw new TypeError("Cannot read properties of undefined (reading 'open')");
  },
}));

const sink = vi.fn((_url: string, _init: RequestInit) =>
  Promise.resolve(new Response(null, { status: 204 })),
);

beforeEach(() => {
  vi.stubGlobal('fetch', sink);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderRow(onIntent: (href: string) => void) {
  render(
    <MemoryRouter>
      <NavLink
        item={{ label: 'Products', href: '/products', icon: ListChecks, scope: 'project' }}
        active={false}
        onIntent={onIntent}
      />
    </MemoryRouter>,
  );
  return screen.getByRole('link', { name: 'Products' });
}

describe('Navigation row hover prefetch', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('prefetches only after the pointer rests on the row', () => {
    const onIntent = vi.fn();
    const link = renderRow(onIntent);
    fireEvent.mouseEnter(link);
    vi.advanceTimersByTime(119);
    expect(onIntent).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onIntent.mock.calls).toEqual([['/products']]);
  });

  it('does not prefetch when the pointer passes over the row', () => {
    const onIntent = vi.fn();
    const link = renderRow(onIntent);
    fireEvent.mouseEnter(link);
    vi.advanceTimersByTime(60);
    fireEvent.mouseLeave(link);
    vi.advanceTimersByTime(500);
    expect(onIntent).not.toHaveBeenCalled();
  });

  it('prefetches at once on keyboard focus', () => {
    const onIntent = vi.fn();
    fireEvent.focus(renderRow(onIntent));
    expect(onIntent.mock.calls).toEqual([['/products']]);
  });
});

describe('Navigation row', () => {
  it('keeps the row when its count throws while rendering, and reports the defect', async () => {
    render(
      <MemoryRouter>
        <nav aria-label="Main">
          <NavLink
            item={{
              label: 'Actions',
              href: '/actions',
              icon: ListChecks,
              badge: 'open-actions',
              scope: 'project',
            }}
            active={false}
            onIntent={() => {}}
          />
        </nav>
      </MemoryRouter>,
    );

    await vi.waitFor(() => expect(sink).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('link', { name: 'Actions' })).toHaveAttribute('href', '/actions');
    const [url, init] = sink.mock.calls[0]!;
    expect(url).toBe('/api/v1/client-errors');
    expect(JSON.parse(String(init.body))).toMatchObject({
      kind: 'render',
      message: "Cannot read properties of undefined (reading 'open')",
      component: 'open-action-count',
    });
  });
});
