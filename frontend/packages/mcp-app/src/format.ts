import { absent, type Formatted, percentText } from '@/lib/format';

export const rate = (value: unknown): Formatted =>
  typeof value === 'number' ? percentText(value) : absent('unavailable');

const dayFormat = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

export const day = (value: unknown, fallback = 'Unknown date') => {
  const instant = typeof value === 'string' ? new Date(value) : null;
  return instant && !Number.isNaN(instant.getTime()) ? dayFormat.format(instant) : fallback;
};
