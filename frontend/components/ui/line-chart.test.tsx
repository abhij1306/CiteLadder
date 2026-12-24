import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { axisPlacement, LineChart } from './line-chart';

afterEach(() => vi.restoreAllMocks());

describe('LineChart', () => {
  it('measures its axis labels, not every charted day', () => {
    const measured: string[] = [];
    const box = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      if (this.id === 'recharts_measurement_span') measured.push(this.textContent);
      return box.call(this);
    });
    const days = Array.from({ length: 480 }, (_, index) => index);
    const { container } = render(
      <LineChart
        label="Clicks by day"
        series={[
          {
            key: 'clicks',
            label: 'Clicks',
            color: 'red',
            values: days,
            comparison: null,
            reversed: false,
            tick: String,
            format: String,
          },
        ]}
        axisLabels={days.map(String)}
        title={String}
        marks={[]}
      />,
    );
    expect(container.querySelector('.recharts-line')).not.toBeNull();
    expect(measured).not.toContain('479');
    expect(measured.length).toBeLessThan(20);
  });
});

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
