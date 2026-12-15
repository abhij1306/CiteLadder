import { policy } from '../config.ts';

const languages = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
const regions = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });

function known(names: Intl.DisplayNames, code: string) {
  try {
    return names.of(code) !== undefined;
  } catch {
    return false;
  }
}

const languageTag = (segment: string) => {
  const parts = /^(?<language>[a-z]{2})(?:[-_](?<region>[a-z]{2}))?$/iu.exec(segment)?.groups;
  if (!parts?.language || !known(languages, parts.language.toLowerCase())) return false;
  return !parts.region || known(regions, parts.region.toUpperCase());
};
const regionTag = (segment: string) =>
  /^[a-z]{2}$/iu.test(segment) && known(regions, segment.toUpperCase());

function segments(url: string) {
  return new URL(url).pathname.split('/').filter(Boolean);
}

function localeSegments(parts: string[]) {
  if (parts[0] && parts[1] && regionTag(parts[0]) && languageTag(parts[1])) return 2;
  return parts[0] && languageTag(parts[0]) ? 1 : 0;
}

export function pathLocale(url: string): string {
  const parts = segments(url);
  return parts.slice(0, localeSegments(parts)).join('/').toLowerCase().replaceAll('-', '_');
}

export function twinKey(url: string): string {
  const parsed = new URL(url);
  const parts = segments(url);
  const rest = parts.slice(localeSegments(parts)).join('/').toLowerCase();
  return `${parsed.host}/${rest}${parsed.search}`;
}

export function pageLanguage(locale: string, documentLanguage = ''): string {
  const tag = locale.split('/').at(-1) || documentLanguage.toLowerCase();
  const language = /^[a-z]{2}/u.exec(tag)?.[0] ?? '';
  return language in policy.internal_links.stop_words ? language : 'en';
}
