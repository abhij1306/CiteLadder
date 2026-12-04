import { describe, expect, it } from 'vite-plus/test';

import { breakNote } from './chart-frame';

describe('breakNote', () => {
  it('explains a gap and a restarted line, and says nothing about an unbroken series', () => {
    const points = [{}, {}, {}];
    expect(breakNote(points, [{ values: [1, 2, 3] }, { values: [null, 2, null] }])).toBeNull();
    expect(breakNote(points, [{ values: [1, null, 3] }])).toBe(
      'A gap is a period with no reading.',
    );
    const broken = [{}, { breakBefore: true }, {}];
    expect(breakNote(broken, [{ values: [1, null, 3] }])).toBe(
      'A gap is a period with no reading. A line starts again where the measurement conditions changed.',
    );
    expect(breakNote(broken, [{ values: [1, null, 3] }], true)).toBe(
      'A gap is a period with no reading.',
    );
    expect(breakNote(broken, [{ values: [1, 2, 3] }], true)).toBe(
      'A dashed line joins runs measured under different conditions.',
    );
  });
});
