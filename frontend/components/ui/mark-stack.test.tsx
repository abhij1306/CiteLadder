import { render, screen } from '@testing-library/react';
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
});
