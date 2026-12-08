import { describe, expect, it } from 'vite-plus/test';

import { stepValue } from './stepper';

describe('stepValue', () => {
  it('steps one at a time inside the range and starts from the floor when the field is empty', () => {
    expect([
      stepValue({ value: 2, delta: -1, min: 2, max: 6 }),
      stepValue({ value: 5, delta: 1, min: 2, max: 6 }),
      stepValue({ value: 6, delta: 1, min: 2, max: 6 }),
      stepValue({ value: '9', delta: -1, min: 2, max: 6 }),
      stepValue({ value: '', delta: 1, min: 1 }),
      stepValue({ value: 'abc', delta: 1, min: 1 }),
      stepValue({ value: 2.6, delta: 1, min: 1 }),
    ]).toEqual([2, 6, 6, 6, 2, 2, 4]);
  });
});
