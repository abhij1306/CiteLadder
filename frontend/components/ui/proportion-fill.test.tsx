import { render } from '@testing-library/react';
import { describe, expect, it } from 'vite-plus/test';

import { ProportionFill, ProportionMark } from './proportion-fill';

const shares = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLElement>('span'), (span) => [
    span.style.getPropertyValue('--share'),
    span.style.getPropertyValue('--share-at'),
  ]);

describe('ProportionFill', () => {
  it('fills its share of the whole, clamped to the track', () => {
    const { container } = render(
      <>
        <ProportionFill value={15} of={60} tone="bg-data-you" />
        <ProportionFill value={140} of={100} tone="bg-data-you" />
        <ProportionFill value={-5} of={100} tone="bg-data-you" />
        <ProportionFill shape="whisker" from={1} value={2} of={4} tone="bg-data-you" />
      </>,
    );
    expect(shares(container)).toEqual([
      ['25%', '0%'],
      ['100%', '0%'],
      ['0%', '0%'],
      ['50%', '25%'],
    ]);
  });

  it('draws a gap, never a zero, for a missing value or an empty whole', () => {
    const { container } = render(
      <>
        <ProportionFill value={null} of={100} tone="bg-data-you" />
        <ProportionFill value={0} of={0} tone="bg-data-you" />
        <ProportionMark at={3} of={0} shape="median" />
        <ProportionFill value={0} of={10} tone="bg-data-you" />
      </>,
    );
    expect(shares(container)).toEqual([['0%', '0%']]);
  });

  it('places a mark at its share along the axis', () => {
    const { container } = render(<ProportionMark at={3} of={4} shape="median" />);
    expect(shares(container)).toEqual([['', '75%']]);
  });
});
