import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';

import { testConfig, testDatabase } from './support.ts';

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
  });
});
