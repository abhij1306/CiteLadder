export const WORKER_DATABASES_ENV = 'API_TEST_WORKER_DATABASES';

export function workerDatabaseCount(): number {
  const count = Number(process.env[WORKER_DATABASES_ENV] ?? 0);
  return Number.isInteger(count) && count > 0 ? count : 0;
}

export function workerDatabaseUrl(url: string, poolId: string): string {
  const next = new URL(url);
  next.pathname = `${next.pathname.replace(/_w\d+$/u, '')}_w${poolId}`;
  return next.href;
}
