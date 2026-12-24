import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';

import { databaseInterruption } from '../src/config/execution.ts';
import { isOwnDatabaseFault } from '../src/db/errors.ts';
import { databaseGateway } from './database-gateway.ts';
import { databaseFault, testConfig, testDatabase } from './support.ts';

const db = testDatabase(testConfig());
const admin = testDatabase(testConfig());

afterAll(async () => {
  await Promise.all([db.destroy(), admin.destroy()]);
});

describe('pooled database connections', () => {
  it('fails the request whose checked-out connection the server terminates and keeps the process up', async () => {
    const failure = await db.connection().execute(async (connection) => {
      const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(
        connection,
      );
      const { rows: killed } = await sql<{ ok: boolean }>`
        select pg_terminate_backend(${rows[0]!.pid}) as ok`.execute(admin);
      expect(killed).toEqual([{ ok: true }]);
      return sql`select 1`.execute(connection).then(
        () => null,
        (error: unknown) => error,
      );
    });
    expect(failure).toBeInstanceOf(Error);
    expect(isOwnDatabaseFault(failure)).toBe(true);
  });

  it('knows its own connection reset during a statement', async () => {
    const proxy = await databaseGateway();
    const through = testDatabase(testConfig({ DATABASE_URL: proxy.url }));
    await sql`select 1`.execute(through);
    setTimeout(proxy.reset, 100);
    const failure = await sql`select pg_sleep(1)`.execute(through).catch((error: unknown) => error);
    await through.destroy();
    await proxy.stop();
    expect(failure).toMatchObject({ code: 'ECONNRESET' });
    expect(isOwnDatabaseFault(failure)).toBe(true);
  });

  it('knows an unreachable database from a website that refuses the connection', async () => {
    const away = testDatabase(testConfig({ DATABASE_URL: 'postgresql://app:app@127.0.0.1:1/app' }));
    const { budgetMs } = databaseInterruption;
    databaseInterruption.budgetMs = 100;
    const ours = await sql`select 1`.execute(away).catch((error: unknown) => error);
    databaseInterruption.budgetMs = budgetMs;
    await away.destroy();
    expect(ours).toMatchObject({ code: 'ECONNREFUSED' });
    expect(isOwnDatabaseFault(ours)).toBe(true);
    expect(isOwnDatabaseFault(databaseFault('ECONNREFUSED'))).toBe(false);
  });
});
