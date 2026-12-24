import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { MarkStack } from './mark-stack';

const marks = [
  { key: 'a', tip: 'Cited by Acme', mark: { name: 'Acme', initials: true } },
  { key: 'b', tip: 'Cited by Birch', mark: { name: 'Birch', initials: true } },
];

function pointer(coarse: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: coarse && query === '(pointer: coarse)',
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe('MarkStack', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('gives each mark its own target under a fine pointer', () => {
    pointer(false);
    render(<MarkStack marks={marks} more={0} />);
    expect(screen.getAllByRole('button')).toEqual([
      screen.getByRole('button', { name: 'Acme' }),
      screen.getByRole('button', { name: 'Birch' }),
    ]);
  });

  it('makes the stack one target carrying every tip under a coarse pointer', () => {
    pointer(true);
    render(<MarkStack marks={marks} more={2} />);
    const [stack, ...rest] = screen.getAllByRole('button');
    expect(rest).toEqual([]);
    expect(stack).toHaveAccessibleName('Acme, Birch, +2 more');
    expect(stack).toHaveAttribute('aria-description', 'Cited by Acme · Cited by Birch');
  });

  it('leaves no empty slot for a logo that does not load, and counts it instead', () => {
    pointer(false);
    const quiet = (name: string) => ({
      key: name,
      tip: name,
      mark: { name, logoUrl: `/logos/${name}`, initials: false },
    });
    const { container } = render(<MarkStack marks={[quiet('Cedar'), quiet('Dogwood')]} more={3} />);
    expect(screen.getAllByRole('button')).toHaveLength(2);

    fireEvent.error(container.querySelector('img[src="/logos/Cedar"]')!);

    expect(screen.getByRole('button')).toHaveAccessibleName('Dogwood');
    expect(container).toHaveTextContent('+4 more, with Cedar');

    fireEvent.error(container.querySelector('img[src="/logos/Dogwood"]')!);

    expect(screen.queryByRole('button')).toBeNull();
    expect(container.textContent).toBe('5, with Cedar, Dogwood');
  });
});
