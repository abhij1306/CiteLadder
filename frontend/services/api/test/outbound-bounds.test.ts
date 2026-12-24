import { createSocket } from 'node:dgram';
import { Resolver } from 'node:dns/promises';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';

import { crawlerRootFacts } from '../src/site-health/crawler-policy.ts';
import { policy } from '../src/config.ts';
import { setLogSink } from '../src/logging.ts';
import { createAddressResolver, createWebsiteFetcher, pinnedRequest } from '../src/safe-fetch.ts';
import {
  acquisitionSettings,
  HostBusyError,
  HostPacer,
  PageAcquirer,
  robotsPolicy,
} from '../src/web-evidence/acquisition.ts';

const options = { maxBytes: 10000, timeoutSeconds: 1, redirects: 5, contentTypes: ['text/html'] };
const address = async () => [{ address: '93.184.216.34', family: 4 }];
const settings = { ...acquisitionSettings({}), robotsBackoff: 0.001 };

const answer = (body: string) => ({
  status: 200,
  location: undefined,
  type: 'text/html',
  body: Buffer.from(body),
});

function acquirerFor(
  robots: (url: URL) => string | Promise<string>,
  overrides: Partial<typeof settings> = {},
) {
  const sent: string[] = [];
  const fetcher = createWebsiteFetcher(address, async (url) => {
    sent.push(url.href);
    return answer(url.pathname === '/robots.txt' ? await robots(url) : '<p>ok</p>');
  });
  return {
    sent,
    acquirer: new PageAcquirer(async () => {}, fetcher, { ...settings, ...overrides }, 0),
  };
}

it('refuses a protocol switch instead of waiting for a response that never comes', async () => {
  const server = createServer((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', () =>
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: x\r\n\r\n'),
    );
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const bound = server.address();
    const port = bound && typeof bound === 'object' ? bound.port : 0;
    await expect(
      pinnedRequest(
        new URL(`http://127.0.0.1:${port}/`),
        { address: '127.0.0.1', family: 4 },
        options,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'unexpected_upgrade' });
  } finally {
    server.close();
  }
});

it('ends a paced redirect chain at one overall deadline', async () => {
  let hops = 0;
  const fetcher = createWebsiteFetcher(address, async (_url, _target, _options, signal) => {
    hops++;
    if (hops > 2) await delay(60_000, undefined, { signal });
    return { status: 302, location: `/${hops}`, type: '', body: Buffer.alloc(0) };
  });
  await expect(
    fetcher('https://shop.test/', {
      ...options,
      timeoutSeconds: 60,
      deadlineSeconds: 0.05,
      gate: (_url, send) => send(),
    }),
  ).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(hops).toBe(3);
});

const noAnswer = (code: string) => Object.assign(new Error(code), { code });

const PUBLIC = [{ address: '93.184.216.35', family: 4 }];
const none = (code: string) => () => Promise.reject<string[]>(noAnswer(code));
const names = (
  v4: () => Promise<string[]>,
  v6: () => Promise<string[]>,
  system: (host: string) => Promise<{ address: string; family: number }[]> = async () => PUBLIC,
) =>
  ({
    direct: () => ({ resolve4: v4, resolve6: v6, cancel: () => undefined }),
    system,
  }) as never;

function captureLogs() {
  const lines: string[] = [];
  const previous = setLogSink((line) => lines.push(line));
  onTestFinished(() => void setLogSink(previous));
  return lines;
}

async function silentNameServer() {
  const socket = createSocket('udp4').bind(0, '127.0.0.1');
  await once(socket, 'listening');
  onTestFinished(() => void socket.close());
  return `127.0.0.1:${socket.address().port}`;
}

it('resolves both address families and reports why a name has none', async () => {
  const { signal } = new AbortController();
  const lookUp = (v4: () => Promise<string[]>, v6: () => Promise<string[]>) =>
    createAddressResolver(names(v4, v6))('shop.test', signal);
  expect(
    await lookUp(
      async () => ['93.184.216.34'],
      async () => ['2606:2800::1'],
    ),
  ).toEqual([
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800::1', family: 6 },
  ]);
  expect(await lookUp(none('ENODATA'), async () => ['2606:2800::1'])).toHaveLength(1);
  await expect(lookUp(none('ENODATA'), none('ENOTFOUND'))).rejects.toMatchObject({
    code: 'ENOTFOUND',
  });
});

it('uses the system lookup while no name server has answered, and warns once', async () => {
  const lines = captureLogs();
  const server = await silentNameServer();
  const resolve = createAddressResolver({
    direct: (bounds) => {
      const resolver = new Resolver(bounds);
      resolver.setServers([server]);
      return resolver;
    },
    system: async () => PUBLIC,
  });
  const signal = AbortSignal.timeout(policy.brand_logos.request_timeout_seconds * 1000);
  expect(await Promise.all(['a.test', 'b.test'].map((host) => resolve(host, signal)))).toEqual([
    PUBLIC,
    PUBLIC,
  ]);
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toMatchObject({
    event: 'website_dns.system_lookup_used',
    level: 'warning',
    error_code: 'ETIMEOUT',
  });
  expect(lines[0]).not.toContain('.test');
});

it.each([
  ['an address', async () => ['93.184.216.34'], 'shop.test', 'ETIMEOUT'],
  ['a missing record', none('ENODATA'), 'shop.test', 'ETIMEOUT'],
  ['a missing name', none('ENOTFOUND'), 'shop.test', 'ETIMEOUT'],
  ['a name refused without asking a server', none('ENOTFOUND'), 'shop.onion', null],
])('after %s, a silent name server falls back only if none answered', async (...row) => {
  captureLogs();
  const [, first, host, failure] = row;
  const { signal } = new AbortController();
  let reply = first;
  const resolve = createAddressResolver(
    names(
      () => reply(),
      () => reply(),
    ),
  );
  await resolve(host, signal).catch(() => undefined);
  reply = none('ETIMEOUT');
  const outcome = await resolve('slow.test', signal).then(
    (addresses) => ({ addresses }),
    ({ code }: { code: string }) => ({ code }),
  );
  expect(outcome).toEqual(failure ? { code: failure } : { addresses: PUBLIC });
});

it('asks again with the full wait when another name was answered meanwhile', async () => {
  const { signal } = new AbortController();
  const bounds: { timeout: number; tries: number }[] = [];
  const system = vi.fn(async () => PUBLIC);
  let expire: (error: Error) => void = () => undefined;
  const slow = new Promise<string[]>((_resolve, reject) => {
    expire = reject;
  });
  const replies = [slow, ['93.184.216.34'], ['93.184.216.36']];
  const resolve = createAddressResolver({
    direct: (asked: { timeout: number; tries: number }) => {
      const reply = replies[bounds.push(asked) - 1]!;
      return { resolve4: async () => reply, resolve6: none('ENODATA'), cancel: () => undefined };
    },
    system,
  } as never);
  const first = resolve('slow.test', signal);
  await resolve('fast.test', signal);
  expire(noAnswer('ETIMEOUT'));
  expect(await first).toEqual([{ address: '93.184.216.36', family: 4 }]);
  expect(bounds.map(({ tries }) => tries)).toEqual([1, 1, policy.web_fetch.dns_tries]);
  expect(system).not.toHaveBeenCalled();
});

it('bounds simultaneous system lookups and releases aborted callers', async () => {
  captureLogs();
  const limit = policy.web_fetch.dns_system_lookups;
  const finish: (() => void)[] = [];
  const system = vi.fn(
    () =>
      new Promise<typeof PUBLIC>((found) => {
        finish.push(() => found(PUBLIC));
      }),
  );
  const resolve = createAddressResolver(names(none('ETIMEOUT'), none('ETIMEOUT'), system));
  const stop = new AbortController();
  const { signal } = new AbortController();
  const stopped = Array.from({ length: limit + 1 }, (_value, index) =>
    resolve(`stopped-${index}.test`, stop.signal),
  );
  await vi.waitFor(() => expect(system).toHaveBeenCalledTimes(limit));
  const patient = resolve('patient.test', signal);
  stop.abort(new Error('stopped'));
  for (const lookup of stopped) await expect(lookup).rejects.toThrow('stopped');
  expect(system).toHaveBeenCalledTimes(limit);
  finish[0]!();
  await vi.waitFor(() => expect(system).toHaveBeenCalledTimes(limit + 1));
  expect(system).toHaveBeenLastCalledWith('patient.test');
  finish.at(-1)!();
  expect(await patient).toEqual(PUBLIC);
});

it('refuses a private address from the system lookup', async () => {
  captureLogs();
  const send = vi.fn(async () => answer('<p>ok</p>'));
  const fetchWith = (address: string) =>
    createWebsiteFetcher(
      createAddressResolver(
        names(none('ETIMEOUT'), none('ETIMEOUT'), async () => [{ address, family: 4 }]),
      ),
      send,
    )('https://shop.test/', options);
  await expect(fetchWith('10.0.0.8')).rejects.toMatchObject({ code: 'ssrf_blocked' });
  expect(send).not.toHaveBeenCalled();
  expect(await fetchWith('93.184.216.35')).toMatchObject({ status: 200 });
});

it('cancels a name lookup when its request is aborted', async () => {
  const stop = new AbortController();
  const rejects: ((error: Error) => void)[] = [];
  const pending = () =>
    new Promise<string[]>((_resolve, reject) => {
      rejects.push(reject);
    });
  const cancel = vi.fn(() => rejects.forEach((reject) => reject(noAnswer('ECANCELLED'))));
  const system = vi.fn(async () => PUBLIC);
  const lookup = createAddressResolver({
    direct: () => ({ resolve4: pending, resolve6: pending, cancel }),
    system,
  } as never)('shop.test', stop.signal);
  stop.abort(new Error('stopped'));
  await expect(lookup).rejects.toThrow('stopped');
  expect(cancel).toHaveBeenCalledOnce();
  expect(system).not.toHaveBeenCalled();
});

it('releases a robots.txt waiter on its own abort and keeps the shared lookup for others', async () => {
  let release: (body: string) => void = () => undefined;
  const { acquirer, sent } = acquirerFor(
    () =>
      new Promise<string>((resolve) => {
        release = resolve;
      }),
  );
  const stop = new AbortController();
  const stopped = acquirer.robots('https://shop.test', stop.signal);
  const patient = acquirer.robots('https://shop.test');
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  stop.abort(new Error('stopped'));
  await expect(stopped).rejects.toThrow('stopped');
  release('User-agent: *\nDisallow: /private');
  expect((await patient).permits('https://shop.test/private')).toBe(false);
  expect(sent).toHaveLength(1);
});

it('keeps robots.txt documents only up to a total size', async () => {
  const body = `User-agent: *\nDisallow: /private\n#${'x'.repeat(1000)}`;
  const { acquirer } = acquirerFor(() => body, { robotsCacheBytes: 5000 });
  for (const host of ['one', 'two', 'three']) await acquirer.robots(`https://${host}.test`); // NOSONAR
  expect(acquirer.cachedRobots('https://one.test')).toBeNull();
  expect(acquirer.cachedRobots('https://two.test')).not.toBeNull();
  expect(acquirer.cachedRobots('https://three.test')).not.toBeNull();
});

it('reads only the groups it uses and says when its own group has more rules than it checks', () => {
  const many = (field: string) =>
    Array.from({ length: 60 }, (_value, index) => `${field}: ${index}`).join('\n');
  const limited = { ...settings, robotsMaxRules: 50 };
  const foreign = `${many('User-agent')}\n${many('Disallow')}\nUser-agent: *\nDisallow: /private`;
  const read = robotsPolicy('https://shop.test', 200, foreign, limited);
  expect(read.permits('https://shop.test/')).toBe(true);
  expect(read.permits('https://shop.test/private')).toBe(false);
  const over = robotsPolicy(
    'https://shop.test',
    200,
    `User-agent: *\nCrawl-delay: 4\n${many('Disallow')}`,
    limited,
  );
  expect(over).toMatchObject({
    transient: false,
    failure: 'robots_rules_limit',
    delay: 4,
  });
  expect(over.admits('https://shop.test/', 'respect')).toBe(false);
  expect(over.admits('https://shop.test/', 'ignore')).toBe(true);
});

it('reads a robots.txt with wildcards up to a limit for each crawler', () => {
  const rules = (count: number) =>
    Array.from({ length: count }, (_value, index) => `Disallow: /*a${index}*b`).join('\n');
  const read = (body: string) => robotsPolicy('https://shop.test', 200, body);
  const split = `User-agent: *\n${rules(2500)}\nUser-agent: GPTBot\n${rules(2500)}`;
  expect(read(split).permits('https://shop.test/xa7yb')).toBe(false);
  expect(read(split).permits('https://shop.test/x')).toBe(true);
  expect(read(`User-agent: *\n${rules(2501)}`).failure).toBe('robots_rules_limit');
});

it('reads its own rules beside a group for another crawler that is over the limit', () => {
  const many = Array.from({ length: 60 }, (_value, index) => `Disallow: /${index}`).join('\n');
  const read = robotsPolicy(
    'https://shop.test',
    200,
    `User-agent: GPTBot\n${many}\nUser-agent: *\nDisallow: /private`,
    { ...settings, robotsMaxRules: 50 },
  );
  expect(read.failure).toBeNull();
  expect(read.permits('https://shop.test/')).toBe(true);
  expect(read.permits('https://shop.test/private')).toBe(false);
  const access = Object.fromEntries(
    crawlerRootFacts(read, 'https://shop.test').map((bot) => [bot.bot_id, bot.root_access]),
  );
  const gpt = policy.crawlers.bots.find((bot) => bot.robots_tokens.includes('GPTBot'))!.bot_id;
  const other = policy.crawlers.bots.find((bot) => !bot.robots_tokens.includes('GPTBot'))!.bot_id;
  expect([access[gpt], access[other]]).toEqual(['unknown', 'allowed']);
});

it('forgets the turn of a request that gave up waiting for its host', async () => {
  const pacer = new HostPacer(1);
  const host = 'https://shop.test';
  let release: () => void = () => undefined;
  const held = pacer.slot(
    host,
    1,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const waits = Array.from({ length: 5 }, () => {
    const stop = new AbortController();
    const wait = pacer.slot(host, 1, async () => {}, stop.signal);
    stop.abort(new Error('stopped'));
    return expect(wait).rejects.toThrow('stopped');
  });
  await Promise.all(waits);
  let busy: unknown;
  try {
    pacer.bookLongWait(host, 1, { maxSeconds: 0.1, maxNextSeconds: 0 });
  } catch (error) {
    busy = error;
  }
  expect(busy instanceof HostBusyError && Math.round(busy.retryAfterSeconds)).toBe(1);
  release();
  await held;
});

it('starts a request that already waits only after a cooldown set meanwhile', async () => {
  const pacer = new HostPacer(2);
  const host = 'https://slow.test';
  await pacer.slot(host, 0.05, async () => {});
  const waiting = pacer.slot(host, 0.05, async () => performance.now());
  await new Promise(setImmediate);
  const cooled = performance.now() + 300;
  pacer.coolDown(host, 0.3);
  expect(await waiting).toBeGreaterThanOrEqual(cooled);
});

it('counts a rule once however many crawlers share it', () => {
  const agents = ['*', ...policy.crawlers.bots.flatMap((bot) => bot.robots_tokens)];
  const shared = [
    ...agents.map((agent) => `User-agent: ${agent}`),
    ...Array.from({ length: 100 }, (_value, index) => `Disallow: /private/${index}/`),
    'User-agent: GPTBot',
    'Allow: /private/7/open',
  ].join('\n');
  const read = robotsPolicy('https://shop.test', 200, shared, { ...settings, robotsMaxRules: 101 });
  const denied = (path: string) =>
    agents.filter((agent) => !read.allows(`https://shop.test${path}`, agent)).length;
  expect([denied('/private/7/open'), denied('/private/7/'), denied('/')]).toEqual([
    agents.length - 1,
    agents.length,
    0,
  ]);
  const limited = robotsPolicy('https://shop.test', 200, shared, {
    ...settings,
    robotsMaxRules: 100,
  });
  expect(limited.failure).toBeNull();
  expect([limited.checks(['GPTBot']), limited.checks(['ClaudeBot'])]).toEqual([false, true]);
});

it('gives a page a later time instead of holding its caller through a long crawl delay', async () => {
  const { acquirer, sent } = acquirerFor(() => 'User-agent: *\nCrawl-delay: 20');
  const hostWait = { maxSeconds: 2, maxNextSeconds: 10 };
  const page = (path: string) =>
    acquirer.fetch(`https://shop.test/${path}`, { ...options, hostWait });
  await page('first');
  const refusals = await Promise.all(
    ['second', 'third'].map((path) =>
      page(path).then(
        () => 0,
        (error: { retryAfterSeconds: number }) => Math.round(error.retryAfterSeconds),
      ),
    ),
  );
  expect(refusals).toEqual([20, 40]);
  expect(sent).toEqual(['https://shop.test/robots.txt', 'https://shop.test/first']);
});

it('holds the next page through a short crawl delay and sends the ones behind it away', async () => {
  const { acquirer, sent } = acquirerFor(() => 'User-agent: *\nCrawl-delay: 0.5');
  const hostWait = { maxSeconds: 0.1, maxNextSeconds: 1 };
  const page = (path: string) =>
    acquirer.fetch(`https://shop.test/${path}`, { ...options, hostWait }).then(
      () => 'sent',
      (error: unknown) => (error instanceof HostBusyError ? 'later' : error),
    );
  await page('first');
  expect(await Promise.all([page('second'), page('third')])).toEqual(['sent', 'later']);
  expect(sent.slice(1)).toEqual(['https://shop.test/first', 'https://shop.test/second']);
});
