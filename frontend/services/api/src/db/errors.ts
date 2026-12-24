function sqlState(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  return typeof error.code === 'string' ? error.code : null;
}

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (sqlState(error) !== '23505') return false;
  if (constraint === undefined) return true;
  return typeof error === 'object' && error !== null && 'constraint' in error
    ? error.constraint === constraint
    : false;
}

export function isForeignKeyViolation(error: unknown): boolean {
  return sqlState(error) === '23503';
}

export function isDataError(error: unknown): boolean {
  return /^2[23]/u.test(sqlState(error) ?? '');
}

const POOL_ACQUIRE_TIMEOUT = 'timeout exceeded when trying to connect';

export function isPoolExhausted(error: unknown): boolean {
  return error instanceof Error && error.message === POOL_ACQUIRE_TIMEOUT;
}

const INTERRUPTED_STATES: ReadonlySet<string> = new Set([
  '57P01',
  '57P02',
  '57P03',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
]);
const INTERRUPTED_MESSAGES =
  /Connection terminated|connection timeout|^timeout expired$|is not queryable|error establishing an SSL connection/iu;
const CONTENTION_STATES: ReadonlySet<string> = new Set(['40001', '40P01', '55P03']);
const OVERLOAD_STATES: ReadonlySet<string> = new Set(['53200', '53300']);

export function isQueryTimeout(error: unknown): boolean {
  return (
    sqlState(error) === '57014' ||
    (error instanceof Error && /Query read timeout/u.test(error.message))
  );
}

export function isConnectionInterrupted(error: unknown): boolean {
  const state = sqlState(error) ?? '';
  return (
    INTERRUPTED_STATES.has(state) ||
    state.startsWith('08') ||
    (error instanceof Error && INTERRUPTED_MESSAGES.test(error.message))
  );
}

export function isTransientDatabaseError(error: unknown): boolean {
  return (
    isConnectionInterrupted(error) ||
    isRetryableContention(error) ||
    isQueryTimeout(error) ||
    isPoolExhausted(error) ||
    OVERLOAD_STATES.has(sqlState(error) ?? '')
  );
}

const databaseFailures = new WeakSet<object>();

export function rethrowDatabaseFailure(error: unknown): never {
  if (typeof error === 'object' && error !== null) databaseFailures.add(error);
  throw error;
}

export function isOwnDatabaseFault(error: unknown): boolean {
  if (!isTransientDatabaseError(error) || isQueryTimeout(error)) return false;
  const socketFailure = sqlState(error)?.startsWith('E') ?? false;
  return !socketFailure || databaseFailures.has(Object(error));
}

export function isRetryableContention(error: unknown): boolean {
  return CONTENTION_STATES.has(sqlState(error) ?? '');
}

export const causedByOwnFault = (error: unknown): boolean =>
  isOwnDatabaseFault(error) || (error instanceof Error && isOwnDatabaseFault(error.cause));
