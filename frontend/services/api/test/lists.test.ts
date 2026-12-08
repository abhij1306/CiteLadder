import { describe, expect, it } from 'vitest';
import { groupBy, jaccard } from '../src/lists.ts';

describe('list reads', () => {
  it('measures set overlap as shared items over all items, and two empty sets as none', () => {
    expect(jaccard(new Set(['a', 'b', 'c']), new Set(['b', 'c', 'd']))).toBe(0.5);
    expect(jaccard(new Set(), new Set())).toBe(0);
  });

  it('groups rows by key in first-seen order', () => {
    const rows = [
      { key: 'b', n: 1 },
      { key: 'a', n: 2 },
      { key: 'b', n: 3 },
    ];
    expect(
      [...groupBy(rows, (row) => row.key)].map(([key, group]) => [key, group.map((row) => row.n)]),
    ).toEqual([
      ['b', [1, 3]],
      ['a', [2]],
    ]);
  });
});
