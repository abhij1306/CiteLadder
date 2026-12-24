import { describe, expect, it } from 'vite-plus/test';

import { isDarkOnClear } from './logo-ink';

const CLEAR = [0, 0, 0, 0];
const INK = [38, 36, 34, 255];
const ORANGE = [240, 90, 40, 255];
const WHITE = [255, 255, 255, 255];

describe('isDarkOnClear', () => {
  it.each([
    { logo: 'a dark mark on nothing', pixels: [CLEAR, INK, INK, CLEAR], dark: true },
    { logo: 'a coloured mark on nothing', pixels: [CLEAR, ORANGE, INK, CLEAR], dark: false },
    { logo: 'a dark tile with a white letter', pixels: [INK, WHITE, INK, INK], dark: false },
    { logo: 'a solid dark tile', pixels: [INK, INK, INK, INK], dark: false },
    { logo: 'an empty picture', pixels: [CLEAR, CLEAR, CLEAR, CLEAR], dark: false },
  ])('reads $logo', ({ pixels, dark }) => {
    expect(isDarkOnClear(new Uint8ClampedArray(pixels.flat()))).toBe(dark);
  });
});
