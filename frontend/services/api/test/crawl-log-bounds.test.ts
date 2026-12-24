import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { body, crawlLogHarness, event, scope } from './crawl-log-fixtures.ts';
import { budget, budgetUse } from '../src/abuse/usage.ts';
import { createApp } from '../src/app.ts';
import { crawlLogs } from '../src/config/crawl-logs.ts';
import { largeLogBatch } from '../src/config/execution.ts';
import { ingest } from '../src/crawl-logs/ingest.ts';
import { createDatabase } from '../src/db/database.ts';
import { lockCrawlState } from '../src/crawl-logs/state.ts';
import { createUpload } from '../src/crawl-logs/uploads.ts';
import { refreshCrawlLogs } from '../src/crawl-logs/rollup.ts';
import { crawlers } from '../src/config/crawlers.ts';
import { crawlerPage } from '../src/crawl-logs/reads.ts';
import { verifyBot } from '../src/crawl-logs/identity.ts';
import { holdClock } from './support.ts';

const { config, db, fixtures, original, now, setup, send } = crawlLogHarness();
beforeAll(() => {
  crawlLogs.ingestion_enabled = true;
});
afterAll(async () => {
  Object.assign(crawlLogs, original);
  await fixtures.cleanup();
  await db.destroy();
});

describe('ingest isolation', () => {
  it.each([
    ['a path with an encoded NUL', { path: '/%00' }],
    ['a path whose encoded URL outgrows its column', { path: '/' + '%E4%B8%80'.repeat(460) }],
    ['a request ID with a NUL', { request_id: 'ray\u0000' }],
  ])('rejects %s and stores the rest of its batch', async (_, changes) => {
    const { source, token } = await setup();
    const response = await send(source.id, token, body(event(changes), event({ path: '/kept' })));
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ lines_matched: 1, lines_rejected: 1 });
    const rows = await db
      .selectFrom('bot_requests')
      .select('display_path')
      .where('source_id', '=', source.id)
      .execute();
    expect(rows).toEqual([{ display_path: '/kept' }]);
  });
});

describe('batches that arrive together', () => {
  const chargedBatches = async (sourceId: string) =>
    (await budgetUse(db, budget('crawl_log_batches'), sourceId)).used;
  const storedBatches = (sourceId: string) =>
    db.selectFrom('crawl_log_batches').select('id').where('source_id', '=', sourceId).execute();

  it('stores thirty batches of one source, large and small, and keeps connections free meanwhile', async () => {
    holdClock();
    const { tenant, source, token } = await setup();
    const small = createDatabase({
      ...config,
      database: { ...config.database, poolSize: 2, maxOverflow: 0 },
    });
    const through = createApp(config, small);
    const held = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const holder = db.transaction().execute(async (trx) => {
      await lockCrawlState(trx, scope(tenant));
      locked.resolve();
      await held.promise;
    });
    try {
      await locked.promise;
      const large = body(event({ path: '/large', ignored: 'x'.repeat(2 * largeLogBatch.bytes) }));
      const sent = [
        send(source.id, token, large, { through }),
        ...Array.from({ length: 29 }, (_, index) =>
          send(source.id, token, body(event({ path: `/${index}` })), { through }),
        ),
      ];
      for (let reads = 0; reads < 20; reads += 1) await sql`select pg_sleep(0.05)`.execute(small); // NOSONAR
      held.resolve();
      expect((await Promise.all(sent)).map((response) => response.status)).toEqual(
        Array(30).fill(202),
      );
      expect(await storedBatches(source.id)).toHaveLength(30);
      expect(await chargedBatches(source.id)).toBe(30);
    } finally {
      held.resolve();
      await holder;
      await small.destroy();
    }
  });

  it('asks a batch beyond the bytes in memory to come back, uncharged, until one ends', async () => {
    holdClock();
    const { source, token } = await setup();
    const large = { 'content-length': String(crawlLogs.max_batch_bytes) };
    const reading = Promise.withResolvers<() => void>();
    const stalled = new ReadableStream(
      {
        pull: (controller) =>
          reading.resolve(() => controller.error(new Error('the sender disconnected'))),
      },
      { highWaterMark: 0 },
    );
    const answered = send(source.id, token, stalled, { headers: large });
    const disconnect = await reading.promise;
    const refused = await send(source.id, token, body(event()), { headers: large });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('5');
    expect(await chargedBatches(source.id)).toBe(0);
    expect((await send(source.id, token, body(event({ path: '/small' })))).status).toBe(202);
    disconnect();
    await answered;
    const after = await send(source.id, token, body(event({ path: '/large' })), { headers: large });
    expect(after.status).toBe(202);
    expect(await chargedBatches(source.id)).toBe(2);
  });

  it('stores a batch whose sender hangs up while it waits its turn', async () => {
    const { tenant, source, token } = await setup();
    const sender = new AbortController();
    const sending = await db.transaction().execute(async (trx) => {
      await lockCrawlState(trx, scope(tenant));
      const first = send(source.id, token, body(event({ path: '/first' })));
      const arrived = Promise.withResolvers<void>();
      const line = new ReadableStream(
        {
          pull: (controller) => {
            controller.enqueue(new Uint8Array(body(event({ path: '/second' }))));
            controller.close();
            arrived.resolve();
          },
        },
        { highWaterMark: 0 },
      );
      const second = send(source.id, token, line, { signal: sender.signal });
      await arrived.promise;
      await sql`select 1`.execute(db);
      sender.abort();
      return [first, second];
    });
    await Promise.all(sending);
    expect(await storedBatches(source.id)).toHaveLength(2);
  });

  it('charges no batch that was refused after its body arrived', async () => {
    holdClock();
    const { source, token } = await setup();
    const refused = await send(source.id, token, Buffer.from([0xff, 0xfe]));
    expect(refused.status).toBe(422);
    expect(await chargedBatches(source.id)).toBe(0);
    expect((await send(source.id, token, body(event()))).status).toBe(202);
    expect(await chargedBatches(source.id)).toBe(1);
  });
});

describe('published IP ranges', () => {
  const bot = crawlers.bots.find((b) => b.bot_id === 'openai_gptbot')!;
  const ranges = {
    id: randomUUID(),
    bot_id: bot.bot_id,
    cidrs: ['192.0.2.128/25', '198.51.100.77/22', '2001:db8:8000::/33', '203.0.113.9/32'],
    content_hash: 'test',
    source_url: 'https://example.test',
    fetched_at: now,
    status: 'succeeded',
  };
  it.each([
    ['192.0.2.200', 'verified'],
    ['192.0.2.127', 'failed_verification'],
    ['198.51.103.1', 'verified'],
    ['198.51.104.1', 'failed_verification'],
    ['::ffff:203.0.113.9', 'verified'],
    ['203.0.113.10', 'failed_verification'],
    ['2001:db8:ffff::1', 'verified'],
    ['2001:db8:7fff::1', 'failed_verification'],
  ])('judges %s as %s at the edge of its range', (ip, verification) => {
    expect(verifyBot(bot, ip, ranges, now, now).verification).toBe(verification);
  });
  it("reads a snapshot's ranges once however many lines it judges", () => {
    let reads = 0;
    const counted = {
      ...ranges,
      get cidrs() {
        reads += 1;
        return ranges.cidrs;
      },
    };
    for (let line = 0; line < 50; line += 1)
      expect(verifyBot(bot, '203.0.113.' + (line + 100), counted, now, now).verification).toBe(
        'failed_verification',
      );
    expect(reads).toBe(1);
  });
});

describe('upload budget', () => {
  it('limits the uploads a project can open in a day', async () => {
    holdClock();
    const { tenant, source } = await setup('upload');
    const open = () =>
      createUpload(
        db,
        scope(tenant),
        source.id,
        { filename: 'part.log', size_bytes: 1 },
        tenant.userId,
      );
    crawlLogs.uploads_per_project_per_day = 2;
    try {
      await open();
      await open();
      await expect(open()).rejects.toMatchObject({ status: 429 });
    } finally {
      crawlLogs.uploads_per_project_per_day = original.uploads_per_project_per_day;
    }
  });
});

describe('crawler breakdown', () => {
  it('lists the most requested folders up to the page size for each bot', async () => {
    const { tenant, source } = await setup();
    const paths = ['/a/x/1', '/a/x/2', '/a/x/3', '/b/y/1', '/b/y/2', '/c/z/1'];
    const as = (user_agent: string) => paths.map((path) => event({ path, user_agent }));
    await ingest(db, source, body(...as('GPTBot/1.0'), ...as('ClaudeBot/1.0')), {});
    await refreshCrawlLogs(db, scope(tenant));
    crawlLogs.max_page_size = 2;
    try {
      const page = await crawlerPage(db, scope(tenant), { limit: 2 });
      expect(page.items.map((item) => item.folders)).toEqual([
        { '/a/x': 3, '/b/y': 2 },
        { '/a/x': 3, '/b/y': 2 },
      ]);
    } finally {
      crawlLogs.max_page_size = original.max_page_size;
    }
  });
});
