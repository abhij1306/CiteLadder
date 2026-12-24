import { Hono } from 'hono';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { databaseInterruption } from '../src/config/execution.ts';
import { isRepeatableRead, noOutage, throughInterruption } from '../src/db/interruptions.ts';
import { onError } from '../src/errors.ts';
import { setLogSink } from '../src/logging.ts';
import { exclusiveDrain } from '../src/workers/runner.ts';
import { databaseGateway } from './database-gateway.ts';
import { testConfig, testDatabase } from './support.ts';

let restoreLogs: ReturnType<typeof setLogSink>;
beforeAll(() => {
  restoreLogs = setLogSink(() => {});
});
afterAll(() => {
  setLogSink(restoreLogs);
});

describe('a database that goes away for a moment', () => {
  let proxy: Awaited<ReturnType<typeof databaseGateway>>;
  let db: ReturnType<typeof testDatabase>;
  beforeEach(async () => {
    proxy = await databaseGateway();
    db = testDatabase(testConfig({ DATABASE_URL: proxy.url, DB_POOL_SIZE: '2' }));
    await sql`select 1`.execute(db);
  });
  afterEach(async () => {
    await db.destroy();
    await proxy.stop();
  });

  it('answers a read and starts a transaction once the server is back', async () => {
    await proxy.stop();
    const one = sql<{ one: number }>`select 1 as one`;
    const read = one.execute(db);
    const transaction = db.transaction().execute((trx) => one.execute(trx));
    setTimeout(() => void proxy.start(), 300);
    expect((await read).rows).toEqual([{ one: 1 }]);
    expect((await transaction).rows).toEqual([{ one: 1 }]);
  });

  it('starts a drain once the server is back', async () => {
    await proxy.stop();
    const live = { signal: new AbortController().signal, deadline: Number.POSITIVE_INFINITY };
    const drained = exclusiveDrain(
      testConfig({ DATABASE_URL: proxy.url }),
      live,
      4000,
    )(async () => 3);
    setTimeout(() => void proxy.start(), 300);
    expect(await drained).toBe(3);
  });

  it('repeats a read whose connection drops, never a write or a statement inside a transaction', async () => {
    proxy.drop('read_probe', 1);
    const read = await sql<{ read_probe: number }>`select 1 as read_probe`.execute(db);
    expect([read.rows, proxy.dropped()]).toEqual([[{ read_probe: 1 }], 1]);

    proxy.drop('write_probe', 2);
    await expect(
      sql`update workspaces set name = 'write_probe' where false`.execute(db),
    ).rejects.toThrow();
    expect(proxy.dropped()).toBe(1);

    proxy.drop('held_probe', 2);
    await expect(
      db.transaction().execute((trx) => sql`select 1 as held_probe`.execute(trx)),
    ).rejects.toThrow();
    expect(proxy.dropped()).toBe(1);
  });
});

describe('API answers for a passing database failure', () => {
  const app = new Hono();
  app.onError(onError);
  const slow = testDatabase(testConfig({ DB_STATEMENT_TIMEOUT_MS: '1000' }));
  app.all('/slow', async (c) => c.json(await sql`select pg_sleep(5)`.execute(slow)));
  app.get('/syntax', async (c) => c.json(await sql.raw('select from where').execute(slow)));
  afterAll(() => slow.destroy());

  it('turns a statement timeout into a 503 with Retry-After that names an unconfirmed save', async () => {
    const [read, write, broken] = await Promise.all([
      app.request('/slow'),
      app.request('/slow', { method: 'POST' }),
      app.request('/syntax'),
    ]);
    expect([read.status, read.headers.get('retry-after')]).toEqual([503, '5']);
    expect([write.status, broken.status]).toEqual([503, 500]);
    expect(await read.json()).toMatchObject({
      error: { code: 'service_unavailable', message: expect.stringContaining('Try again') },
    });
    expect(await write.json()).toMatchObject({
      error: { message: expect.stringContaining('may not have been saved') },
    });
  });
});

describe('interruption retries', () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  const run = async (failure: Error) => {
    let clock = 0;
    let calls = 0;
    const waits: number[] = [];
    await throughInterruption(
      async () => {
        calls++;
        throw failure;
      },
      {
        clock: {
          now: () => clock,
          random: () => 1,
          pause: async (ms) => {
            waits.push(ms);
            clock += ms;
          },
        },
      },
    ).catch((error: unknown) => expect(error).toBe(failure));
    return { calls, waits, clock };
  };

  it('backs off inside one total budget, and never repeats a timeout or a full pool', async () => {
    const interrupted = await run(refused);
    expect(interrupted.waits).toEqual([200, 400, 800, 1500, 1500]);
    expect(interrupted.clock).toBeLessThan(databaseInterruption.budgetMs);
    const timeout = Object.assign(new Error('statement timeout'), { code: '57014' });
    const full = new Error('timeout exceeded when trying to connect');
    expect([(await run(timeout)).calls, (await run(full)).calls]).toEqual([1, 1]);
  });

  it.each(['3D000', '28P01', 'ENOTFOUND'])(
    'fails at once on %s, a setting that waiting cannot mend',
    async (code) => {
      expect(await run(Object.assign(new Error('refused'), { code }))).toMatchObject({
        calls: 1,
        waits: [],
      });
    },
  );

  it('logs the cause of each wait without the server text', async () => {
    const lines: string[] = [];
    const restore = setLogSink((line) => lines.push(line));
    try {
      await run(refused);
    } finally {
      setLogSink(restore);
    }
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      event: 'database_interruption_retry',
      error_code: 'ECONNREFUSED',
    });
    expect(lines.join('')).not.toContain('connect ECONNREFUSED');
  });

  it('stops waiting once an outage has used the budget, and waits again after a recovery', async () => {
    let clock = 0;
    let down = true;
    const outage = noOutage();
    const attempt = async () => {
      let calls = 0;
      await throughInterruption(
        async () => {
          calls++;
          if (down) throw refused;
        },
        {
          outage,
          clock: {
            now: () => clock,
            random: () => 1,
            pause: async (ms) => {
              clock += ms;
            },
          },
        },
      ).catch(() => undefined);
      return calls;
    };
    const first = await attempt();
    clock += 10_000;
    const during = await attempt();
    down = false;
    await attempt();
    down = true;
    expect([first, during, await attempt()]).toEqual([6, 1, 6]);
  });

  it.each([
    ['select "updated_at" from "audits"', true],
    ['with picked as (select 1) select * from picked', true],
    ['with moved as (delete from t returning id) select * from moved', false],
    ['select pg_try_advisory_lock(1)', false],
    ['select id from t for update skip locked', false],
    ["select nextval('seq')", false],
    ['update t set a = 1', false],
  ])('reads %s as repeatable: %s', (statement, expected) => {
    expect(isRepeatableRead(statement)).toBe(expected);
  });
});
