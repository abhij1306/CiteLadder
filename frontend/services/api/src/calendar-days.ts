export const DAY_MS = 86_400_000;

export type CadenceStep = Readonly<{ days: number; months: number }>;

function stepFrom(step: CadenceStep, anchor: Date, count: number) {
  const target = new Date(anchor.getTime() + step.days * count * DAY_MS);
  if (!step.months) return target;
  const month = anchor.getUTCMonth() + step.months * count;
  const lastDay = new Date(Date.UTC(anchor.getUTCFullYear(), month + 1, 0)).getUTCDate();
  target.setUTCFullYear(anchor.getUTCFullYear(), month, Math.min(anchor.getUTCDate(), lastDay));
  return target;
}

export function nextCadenceOccurrence(step: CadenceStep, anchor: Date, after: Date) {
  let count = 1;
  if (step.days && after > anchor)
    count = Math.max(1, Math.floor((after.getTime() - anchor.getTime()) / (step.days * DAY_MS)));
  let next = stepFrom(step, anchor, count);
  while (next <= after) next = stepFrom(step, anchor, ++count);
  return next;
}

const DATE_TIME_LENGTH = '0000-00-00T00:00:00.000Z'.length;
export const dayStart = (day: string) => new Date(`${day}T00:00:00Z`);
export function utcDay(date: Date): string {
  const text = date.toISOString();
  if (text.length !== DATE_TIME_LENGTH) throw new RangeError('Day outside years 0000 to 9999');
  return text.slice(0, 10);
}

export function addDays(day: string, days: number): string {
  return utcDay(new Date(dayStart(day).getTime() + days * DAY_MS));
}

export const inclusiveDays = (start: string, end: string) =>
  (Date.parse(end) - Date.parse(start)) / DAY_MS + 1;

export const eachDay = (start: string, end: string) =>
  Array.from({ length: inclusiveDays(start, end) }, (_, index) => addDays(start, index));

const dayFormats = new Map<string, Intl.DateTimeFormat>();
export function reportingDay(at: Date, timeZone: string) {
  if (timeZone === 'UTC') return at.toISOString().slice(0, 10);
  let format = dayFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dayFormats.set(timeZone, format);
  }
  const parts = format.formatToParts(at);
  return ['year', 'month', 'day']
    .map((type) => parts.find((part) => part.type === type)!.value)
    .join('-');
}
