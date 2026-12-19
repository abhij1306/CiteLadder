import { describe, expect, it } from 'vitest';
import { linePoints } from '@/components/ui/trend-line';

const at = (day: number) => Date.UTC(2026, 9, day);

describe('linePoints', () => {
  it('places points by time between the lowest and highest value', () => {
    expect(
      linePoints(
        [
          { value: 20, timestamp: at(1), breakBefore: true },
          { value: 40, timestamp: at(3), breakBefore: false },
          { value: 30, timestamp: at(11), breakBefore: true },
        ],
        108,
      ),
    ).toEqual([null, [4, 60], [24, 4], null, [104, 32]]);
  });
  it('centres a flat window and a single run', () => {
    expect(
      linePoints(
        [
          { value: 5, timestamp: at(1) },
          { value: null, timestamp: at(2) },
          { value: 5, timestamp: at(3) },
        ],
        108,
      ),
    ).toEqual([[4, 32], null, [104, 32]]);
    expect(linePoints([{ value: 12, timestamp: at(1) }], 108)).toEqual([[54, 32]]);
  });
});
