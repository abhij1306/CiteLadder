import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { COLOR_THEME_COOKIE, setColorTheme, useColorTheme } from './color-theme';

describe('useColorTheme', () => {
  afterEach(() => {
    document.cookie = `${COLOR_THEME_COOKIE}=; Max-Age=0; Path=/`;
    delete document.documentElement.dataset.colorTheme;
  });

  it('applies a chosen theme to the root and clears it again for the default', () => {
    const { result } = renderHook(() => useColorTheme());
    expect(result.current).toBe('default');

    act(() => setColorTheme('nord'));
    expect(result.current).toBe('nord');
    expect(document.documentElement).toHaveAttribute('data-color-theme', 'nord');
    expect(document.cookie).toContain(`${COLOR_THEME_COOKIE}=nord`);

    act(() => setColorTheme('default'));
    expect(result.current).toBe('default');
    expect(document.documentElement).not.toHaveAttribute('data-color-theme');
    expect(document.cookie).not.toContain(`${COLOR_THEME_COOKIE}=`);
  });

  it('applies a theme saved while nothing was listening as soon as the menu mounts', () => {
    document.cookie = `${COLOR_THEME_COOKIE}=gruvbox; Path=/`;
    expect(document.documentElement).not.toHaveAttribute('data-color-theme');

    renderHook(() => useColorTheme());
    expect(document.documentElement).toHaveAttribute('data-color-theme', 'gruvbox');
  });

  it('picks up a theme another tab chose and ignores an unknown cookie value', () => {
    const { result } = renderHook(() => useColorTheme());

    act(() => {
      document.cookie = `${COLOR_THEME_COOKIE}=tokyo-night; Path=/`;
      window.dispatchEvent(new Event('focus'));
    });
    expect(result.current).toBe('tokyo-night');
    expect(document.documentElement).toHaveAttribute('data-color-theme', 'tokyo-night');

    act(() => {
      document.cookie = `${COLOR_THEME_COOKIE}=neon; Path=/`;
      window.dispatchEvent(new Event('focus'));
    });
    expect(result.current).toBe('default');
    expect(document.documentElement).not.toHaveAttribute('data-color-theme');
  });
});
