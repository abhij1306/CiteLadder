import { describe, expect, it } from 'vite-plus/test';

import { axisPlacement } from './line-chart';

describe('axisPlacement', () => {
  it.each([
    [1, ['left']],
    [2, ['left', 'right']],
    [3, ['hidden', 'hidden', 'hidden']],
    [4, ['hidden', 'hidden', 'hidden', 'hidden']],
  ])(
    'anchors the first metric on the left axis, the second on the right, and hides both for %i metrics',
    (count, placements) => {
      expect(Array.from({ length: count }, (_, index) => axisPlacement(index, count))).toEqual(
        placements,
      );
    },
  );
});
