/**
 * Shared display-format vocabulary — ONE owner for the
 * date / count / URL / snapshot-granularity formatters the Traffic,
 * AI Referrals, and Settings→Integrations surfaces all render with.
 *
 * The domain modules (`lib/traffic/traffic`, `lib/ai-traffic/options`,
 * `lib/ai-traffic/series`) re-export these under their local names so
 * domain import sites stay local; new code should import from here.
 *
 * Everything is pure and framework-free. Calendar bucket dates are fixed to
 * UTC; timestamp displays receive an explicit resolved timezone. Unparseable
 * input passes through untouched — never a fabricated value.
 */
import type { z } from 'zod';

import type { snapshotGranularitySchema } from '@citeladder/contracts/analytics';

type BucketGranularity = z.infer<typeof snapshotGranularitySchema>;

export const ABSENCE_STATES = [
  'not_measured',
  'not_connected',
  'not_set',
  'not_run',
  'none',
  'not_applicable',
  'unavailable',
  'too_few',
] as const;

export type DataAvailabilityState = (typeof ABSENCE_STATES)[number];

const availabilityLabels: Record<DataAvailabilityState, string> = {
  not_measured: 'Not measured',
  not_connected: 'Not connected',
  not_set: 'Not set',
  not_run: 'Not run yet',
  none: 'None',
  not_applicable: 'Not applicable',
  unavailable: 'Unavailable',
  too_few: 'Too few',
};

export function availabilityLabel(state: DataAvailabilityState): string {
  return availabilityLabels[state];
}

export type Absent = Readonly<{ absent: DataAvailabilityState }>;

export type Formatted = string | Absent;

export function absent(state: DataAvailabilityState = 'not_measured'): Absent {
  return { absent: state };
}

export function isAbsent(value: unknown): value is Absent {
  return typeof value === 'object' && value !== null && 'absent' in value;
}

export function formattedText(value: Formatted): string {
  return isAbsent(value) ? availabilityLabel(value.absent) : value;
}

export const ABSENCE_MARK = '—';

export function formatPercent(fraction: number): string;
export function formatPercent(fraction: number | null): Formatted;
export function formatPercent(fraction: number | null): Formatted {
  if (fraction === null) return absent();
  return percentText(fraction);
}

const PERCENT_TICK = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 2 });

export function percentTick(value: number): string {
  return `${PERCENT_TICK.format(value)}%`;
}

export function percentText(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

const PLAIN_AMOUNT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const CURRENCY_AMOUNTS = new Map<string, Intl.NumberFormat | null>();

function currencyFormat(currency: string): Intl.NumberFormat | null {
  if (!CURRENCY_AMOUNTS.has(currency)) {
    let format: Intl.NumberFormat | null = null;
    try {
      format = new Intl.NumberFormat('en-US', { style: 'currency', currency });
    } catch {}
    CURRENCY_AMOUNTS.set(currency, format);
  }
  return CURRENCY_AMOUNTS.get(currency) ?? null;
}

export function formatAmount(amount: number, currency: string | null): string {
  const format = currency && /^[A-Z]{3}$/u.test(currency) ? currencyFormat(currency) : null;
  if (format) return format.format(amount);
  const number = PLAIN_AMOUNT.format(amount);
  return currency ? `${number} ${currency}` : number;
}

export function formatMean(value: number): string {
  return value.toFixed(1);
}

export const GRANULARITY_OPTIONS: readonly { value: BucketGranularity; label: string }[] = [
  { value: 'day', label: 'Day' },
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
] as const;

export function formatShortDate(isoDay: string): string {
  const date = new Date(`${isoDay}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return isoDay;
  return dateFormat('short-date', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(date);
}

export function formatWindowDate(isoDay: string): string {
  const date = new Date(`${isoDay}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return isoDay;
  return dateFormat('window-date', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

export function formatMonth(isoMonth: string): string {
  const date = new Date(`${isoMonth.slice(0, 7)}-01T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return isoMonth;
  return dateFormat('month', { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(date);
}

const dateFormats = new Map<string, Intl.DateTimeFormat>();

export function dateFormat(
  variant: string,
  options: Intl.DateTimeFormatOptions,
  locale = 'en-US',
): Intl.DateTimeFormat {
  const key = `${variant}\u0000${options.timeZone}\u0000${locale}`;
  let format = dateFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, options);
    dateFormats.set(key, format);
  }
  return format;
}

export function formatDisplayTimestamp(timestamp: string, timeZone: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  try {
    return dateFormat('instant', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone,
    }).format(date);
  } catch {
    return timeZone === 'UTC' ? timestamp : formatDisplayTimestamp(timestamp, 'UTC');
  }
}

export function formatDisplayDate(timestamp: string, timeZone: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  try {
    return dateFormat('date', { dateStyle: 'medium', timeZone }).format(date);
  } catch {
    return timeZone === 'UTC' ? timestamp : formatDisplayDate(timestamp, 'UTC');
  }
}

export function formatDisplayShortDate(timestamp: string, timeZone: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  try {
    return dateFormat('short-date', { month: 'short', day: 'numeric', timeZone }).format(date);
  } catch {
    return timeZone === 'UTC' ? timestamp : formatDisplayShortDate(timestamp, 'UTC');
  }
}

export function formatDisplayShortTimestamp(timestamp: string, timeZone: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  try {
    return dateFormat('short-instant', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone,
    }).format(date);
  } catch {
    return timeZone === 'UTC' ? timestamp : formatDisplayShortTimestamp(timestamp, 'UTC');
  }
}

export function formatScore(score: number | null): Formatted {
  return score === null || Number.isNaN(score) ? absent() : `${Math.round(score)}`;
}

const numberFormat = new Intl.NumberFormat('en-US');

export function formatCount(value: number): string {
  return numberFormat.format(value);
}

export function formatFixed(value: number, digits: number): string {
  return value.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

export function pluralCount(count: number, noun: string): string {
  return `${formatCount(count)} ${noun}${count === 1 ? '' : 's'}`;
}

export function endSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

const MAX_URL_DECODE_PASSES = 3;

export function readableUrl(value: string): string {
  let current = value;
  for (let pass = 0; pass < MAX_URL_DECODE_PASSES; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return current;
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}

export function shortUrlTitle(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return readableUrl(value);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return readableUrl(value);
  const host = url.hostname.replace(/^www\./u, '');
  const segments = url.pathname.split('/').filter(Boolean);
  const last = segments.at(-1);
  if (last === undefined) return host;
  return `${host}${segments.length > 1 ? '/…' : ''}/${readableUrl(last)}`;
}

function originOf(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

export function sharedOrigin(values: readonly string[]): string | null {
  const [first, ...rest] = values.map(originOf);
  if (first === undefined || first === null) return null;
  return rest.every((origin) => origin === first) ? first : null;
}

export function ownOrigin(url: string, website: string | null | undefined): string | null {
  try {
    return isOwnHost(new URL(url).host, website) ? originOf(url) : null;
  } catch {
    return null;
  }
}

export function isOwnHost(host: string, website: string | null | undefined): boolean {
  const bare = (value: string) => value.toLowerCase().replace(/^www\./u, '');
  try {
    return Boolean(website) && bare(host) === bare(new URL(website ?? '').host);
  } catch {
    return false;
  }
}

export function urlCellText(value: string, origin: string | null): string {
  const readable = readableUrl(value);
  if (origin === null || originOf(value) !== origin || !value.startsWith(origin)) return readable;
  const path = readableUrl(value.slice(origin.length));
  return path === '' ? '/' : path;
}

const URL_SEGMENT_KEPT = 32;
const URL_TAIL_KEPT = 28;
const URL_TAIL_MIN = 12;

function wordStart(text: string, start: number): number {
  if (start === 0 || /[-_./]/u.test(text.charAt(start - 1))) return start;
  const next = text.slice(start).search(/[-_.]/u);
  const moved = start + next + 1;
  return next < 0 || text.length - moved < URL_TAIL_MIN ? start : moved;
}

export function urlCut(
  text: string,
  keep: 'segment' | 'words' = 'segment',
): { head: string; tail: string } {
  if (/\s/u.test(text) && !text.includes('/')) return { head: '', tail: text };
  const slash = text.replace(/\/$/u, '').lastIndexOf('/');
  const keepSegment = keep === 'segment' && slash > 0 && text.length - slash <= URL_SEGMENT_KEPT;
  const start = keepSegment ? slash : wordStart(text, Math.max(0, text.length - URL_TAIL_KEPT));
  return { head: text.slice(0, start), tail: text.slice(start) };
}
