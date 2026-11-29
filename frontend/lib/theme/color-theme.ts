import { useSyncExternalStore } from 'react';

import { readCookie, withoutTransitions, writeSharedCookie } from './theme';

export const COLOR_THEMES = [
  'default',
  'oled',
  'catppuccin',
  'dracula',
  'everforest',
  'github',
  'gruvbox',
  'nord',
  'one',
  'rose-pine',
  'solarized',
  'tokyo-night',
] as const;
export type ColorTheme = (typeof COLOR_THEMES)[number];

export const COLOR_THEME_COOKIE = 'citeladder_color_theme';

const listeners = new Set<() => void>();

export function parseColorTheme(value: string | undefined): ColorTheme {
  return COLOR_THEMES.find((theme) => theme === value) ?? 'default';
}

function storedColorTheme(): ColorTheme {
  return parseColorTheme(readCookie(COLOR_THEME_COOKIE));
}

export function previewColorTheme(theme: ColorTheme) {
  const root = document.documentElement;
  if (parseColorTheme(root.dataset.colorTheme) === theme) return;
  withoutTransitions(() => {
    if (theme === 'default') delete root.dataset.colorTheme;
    else root.dataset.colorTheme = theme;
  });
}

function apply() {
  previewColorTheme(storedColorTheme());
  for (const listener of listeners) listener();
}

export function endColorThemePreview() {
  previewColorTheme(storedColorTheme());
}

export function setColorTheme(theme: ColorTheme) {
  writeSharedCookie(COLOR_THEME_COOKIE, theme === 'default' ? null : theme);
  apply();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    previewColorTheme(storedColorTheme());
    window.addEventListener('focus', apply);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener('focus', apply);
  };
}

export function useColorTheme(): ColorTheme {
  return useSyncExternalStore(subscribe, storedColorTheme, () => 'default');
}
