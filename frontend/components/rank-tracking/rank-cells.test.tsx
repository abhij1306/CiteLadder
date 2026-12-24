import { render } from '@testing-library/react';
import { describe, expect, it } from 'vite-plus/test';

import type { RankCheck } from '@citeladder/contracts/rank-tracking';

import { RankAio, RankChange, RankPosition } from './rank-cells';

const observed = (position: number | null): RankCheck => ({
  kind: 'observed',
  checked_at: '2026-12-01T08:00:00Z',
  position,
  url: position === null ? null : 'https://acme.example/trail',
  aio: { kind: 'absent' },
  competitors: [],
});
const notRun: RankCheck = { kind: 'not_run' };
const failed: RankCheck = {
  kind: 'failed',
  checked_at: '2026-12-01T08:00:00Z',
  error_code: 'timeout',
};

const shown = (node: Parameters<typeof render>[0]) => {
  const { container, unmount } = render(node);
  const text = container.textContent;
  unmount();
  return text;
};

describe('rank cells', () => {
  it('keeps a check that never ran apart from a check that found no rank', () => {
    expect(
      [notRun, failed, observed(null), observed(4)].map((check) =>
        shown(<RankPosition check={check} />),
      ),
    ).toEqual(['—Not run yet', 'Failed', 'Not ranked', '4']);
  });

  it('says the overview sources are hidden instead of calling them not cited', () => {
    const overview = (kind: 'not_cited' | 'unresolved'): RankCheck => ({
      kind: 'observed',
      checked_at: '2026-12-01T08:00:00Z',
      position: 3,
      url: 'https://acme.example/trail',
      aio: { kind },
      competitors: [],
    });
    expect(shown(<RankAio check={overview('unresolved')} />)).toBe('Sources hidden by Google');
    expect(shown(<RankAio check={overview('not_cited')} />)).not.toContain('hidden');
  });

  it('reads a move between two checks, where a lower position is better', () => {
    expect(
      [
        [observed(3), observed(7)],
        [observed(12), observed(null)],
        [observed(null), observed(5)],
        [observed(null), observed(null)],
        [notRun, notRun],
        [observed(3), failed],
      ].map(([previous, latest]) =>
        shown(<RankChange row={{ previous: previous!, latest: latest! }} />),
      ),
    ).toEqual(['up +4', 'Dropped', 'Entered', '—None', '—Not run yet', '—Unavailable']);
    const { container } = render(
      <RankChange row={{ previous: observed(3), latest: observed(7) }} />,
    );
    expect(container.querySelector('[data-outcome]')?.getAttribute('data-outcome')).toBe(
      'worsened',
    );
  });
});
