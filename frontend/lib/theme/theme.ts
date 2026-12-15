import { useSyncExternalStore } from 'react';

/**
 * The one light/dark/system preference for the app, kept in a cookie (on the
 * parent domain when the app is served from a subdomain). With no cookie the
 * preference is `system`, which follows the device's colour scheme live.
 *
 * The document's `data-theme` attribute is the resolved theme. Each surface's
 * <head> loads `/theme-preference.js` before first paint (it repeats
 * THEME_COOKIE inline, since it runs before any module loads); this module
 * keeps the attribute current after that.
 */
export type ThemePreference = 'light' | 'dark' | 'system';
export type Theme = 'light' | 'dark';

export const THEME_COOKIE = 'citeladder_theme';
const THEME_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
const DARK_QUERY = '(prefers-color-scheme: dark)';

const listeners = new Set<() => void>();

function isExplicit(value: string | undefined): value is Theme {
  return value === 'light' || value === 'dark';
}

export function readCookie(name: string): string | undefined {
  return document.cookie
    .split('; ')
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

function storedPreference(): ThemePreference {
  const entry = readCookie(THEME_COOKIE);
  return isExplicit(entry) ? entry : 'system';
}

export function themeCookieDomain(hostname: string): string | null {
  if (hostname === 'localhost' || /^[\d.]+$/.test(hostname) || hostname.includes(':')) return null;
  const labels = hostname.split('.');
  if (labels.length < 2) return null;
  return labels.length > 2 ? labels.slice(1).join('.') : hostname;
}

export function writeSharedCookie(name: string, value: string | null) {
  const domain = themeCookieDomain(window.location.hostname);
  const domainPart = domain ? '; Domain=' + domain : '';
  const securePart = window.location.protocol === 'https:' ? '; Secure' : '';
  const scope = '; Path=/; SameSite=Lax' + domainPart + securePart;
  document.cookie =
    value === null
      ? `${name}=; Max-Age=0${scope}`
      : `${name}=${value}; Max-Age=${THEME_COOKIE_MAX_AGE}${scope}`;
}

function systemTheme(): Theme {
  return window.matchMedia?.(DARK_QUERY).matches ? 'dark' : 'light';
}

function resolve(preference: ThemePreference): Theme {
  return preference === 'system' ? systemTheme() : preference;
}

function withoutTransitions(change: () => void) {
  const pause = document.createElement('style');
  pause.textContent = '*,*::before,*::after{transition:none!important}';
  document.head.append(pause);
  change();
  window.requestAnimationFrame(() => window.requestAnimationFrame(() => pause.remove()));
}

export function crossFadeTheme(change: () => void) {
  const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? true;
  const fade = still ? undefined : document.startViewTransition?.(() => withoutTransitions(change));
  if (!fade) withoutTransitions(change);
}

function apply() {
  const theme = resolve(storedPreference());
  const root = document.documentElement;
  const notify = () => {
    for (const listener of listeners) listener();
  };
  if (root.dataset.theme === theme) {
    notify();
    return;
  }
  crossFadeTheme(() => {
    root.dataset.theme = theme;
    document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', theme);
    notify();
  });
}

export function setThemePreference(preference: ThemePreference) {
  writeSharedCookie(THEME_COOKIE, preference === 'system' ? null : preference);
  apply();
}

function onExternalChange() {
  apply();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.matchMedia?.(DARK_QUERY).addEventListener('change', onExternalChange);
    window.addEventListener('focus', onExternalChange);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.matchMedia?.(DARK_QUERY).removeEventListener('change', onExternalChange);
      window.removeEventListener('focus', onExternalChange);
    }
  };
}

function currentTheme(): Theme {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, currentTheme, () => 'light');
}

export function useThemePreference(): ThemePreference {
  return useSyncExternalStore(subscribe, storedPreference, () => 'system');
}
