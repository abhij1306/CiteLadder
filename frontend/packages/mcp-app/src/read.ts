class Mismatch extends Error {}

function mismatch(): never {
  throw new Mismatch('Unexpected shape');
}

export type Reader<T> = (value: unknown) => T;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const text: Reader<string> = (value) => (typeof value === 'string' ? value : mismatch());

export const where =
  <T>(read: Reader<T>, holds: (value: T) => boolean): Reader<T> =>
  (value) => {
    const found = read(value);
    return holds(found) ? found : mismatch();
  };

export const trimmed: Reader<string> = (value) => text(value).trim() || mismatch();

export const number: Reader<number> = (value) =>
  typeof value === 'number' && Number.isFinite(value) ? value : mismatch();

export const integer = where(number, Number.isInteger);

export const flag: Reader<boolean> = (value) => (typeof value === 'boolean' ? value : mismatch());

export const record: Reader<Record<string, unknown>> = (value) =>
  isRecord(value) ? value : mismatch();

export const nullable =
  <T>(read: Reader<T>): Reader<T | null> =>
  (value) =>
    value === null ? null : read(value);

export const optional =
  <T>(read: Reader<T>): Reader<T | undefined> =>
  (value) =>
    value === undefined ? undefined : read(value);

export const list =
  <T>(read: Reader<T>): Reader<T[]> =>
  (value) =>
    Array.isArray(value) ? value.map(read) : mismatch();

export const oneOf =
  <const T extends readonly string[]>(options: T): Reader<T[number]> =>
  (value) =>
    options.find((option) => option === value) ?? mismatch();

export const defaulted =
  <T>(read: Reader<T>, fallback: T): Reader<T> =>
  (value) =>
    value === undefined ? fallback : read(value);

type Fields = Readonly<Record<string, Reader<unknown>>>;
type Shaped<F extends Fields> = { [K in keyof F]: ReturnType<F[K]> };

export function shape<F extends Fields>(fields: F, closed?: boolean): Reader<Shaped<F>>;
export function shape(fields: Fields, closed = false): Reader<Record<string, unknown>> {
  return (value) => {
    const source = record(value);
    if (closed && Object.keys(source).some((key) => !Object.hasOwn(fields, key))) mismatch();
    const entries = Object.entries(fields).flatMap(([key, read]) => {
      const field = read(source[key]);
      return field === undefined ? [] : [[key, field] as const];
    });
    return Object.fromEntries(entries);
  };
}

export function attempt<T>(read: Reader<T>, value: unknown): T | null {
  try {
    return read(value);
  } catch (error) {
    if (error instanceof Mismatch) return null;
    throw error;
  }
}
