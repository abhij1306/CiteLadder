import { setImmediate as settle } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/errors.ts';
import { listen } from '../src/http/listen.ts';
import { withRequestLife } from '../src/http/request-life.ts';
import { WorkTurns } from '../src/http/work-turns.ts';

function recorder(capacity: ConstructorParameters<typeof WorkTurns>[0]) {
  const turns = new WorkTurns(capacity);
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  const ask = (holder: string, name: string) =>
    turns.run(holder, () => {
      started.push(name);
      const work = Promise.withResolvers<string>();
      finish.set(name, () => work.resolve(name));
      return work.promise;
    });
  const end = async (name: string) => {
    finish.get(name)?.();
    await settle();
  };
  return { started, ask, end };
}

describe('work that waits for its turn', () => {
  it('starts another holder before the next request of one that is already running', async () => {
    const { started, ask, end } = recorder({
      slots: 2,
      perHolder: 1,
      waiting: 5,
      waitSeconds: 5,
      retryAfterSeconds: 9,
    });
    const work = [ask('a', 'a1'), ask('a', 'a2'), ask('a', 'a3'), ask('b', 'b1'), ask('c', 'c1')];
    await settle();
    expect(started).toEqual(['a1', 'b1']);
    await end('b1');
    expect(started).toEqual(['a1', 'b1', 'c1']);
    await end('a1');
    expect(started).toEqual(['a1', 'b1', 'c1', 'a2']);
    for (const name of ['c1', 'a2', 'a3']) await end(name); // NOSONAR
    expect(await Promise.all(work)).toEqual(['a1', 'a2', 'a3', 'b1', 'c1']);
  });

  it('refuses one holder past its waiting requests and frees a turn when work fails', async () => {
    const turns = new WorkTurns({
      slots: 1,
      perHolder: 1,
      waiting: 1,
      waitSeconds: 5,
      retryAfterSeconds: 9,
    });
    const first = Promise.withResolvers<string>();
    const failing = turns.run('a', () => first.promise);
    const next = turns.run('a', async () => 'next');
    await expect(turns.run('a', async () => 'refused')).rejects.toMatchObject({
      status: 429,
      headers: { 'retry-after': '9' },
    });
    const other = turns.run('b', async () => 'other');
    first.reject(new Error('broken'));
    await expect(failing).rejects.toThrow('broken');
    expect(await Promise.all([next, other])).toEqual(['next', 'other']);
  });
});

async function served(waitSeconds: number) {
  const turns = new WorkTurns({
    slots: 1,
    perHolder: 1,
    waiting: 5,
    waitSeconds,
    retryAfterSeconds: 9,
  });
  const finish = Promise.withResolvers<void>();
  const started = new Map<string, PromiseWithResolvers<void>>();
  const start = (name: string) => {
    const known = started.get(name) ?? Promise.withResolvers<void>();
    started.set(name, known);
    return known;
  };
  const answer = async (request: Request) => {
    const name = new URL(request.url).pathname.slice(1);
    start(`asked ${name}`).resolve();
    try {
      await turns.run(name, async (signal) => {
        start(name).resolve();
        const stopped = Promise.withResolvers<void>();
        signal.addEventListener('abort', () => stopped.resolve(), { once: true });
        await Promise.race([finish.promise, stopped.promise]);
        signal.throwIfAborted();
      });
      return new Response('done');
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return new Response(error.message, { status: error.status });
    }
  };
  const ready = Promise.withResolvers<number>();
  const server = listen(
    (request) => withRequestLife(request, () => answer(request)),
    { hostname: '127.0.0.1', port: 0 },
    { ready: ({ port }) => ready.resolve(port) },
  );
  const port = await ready.promise;
  return {
    turns,
    finish: finish.resolve,
    started: (name: string) => start(name).promise,
    ask: (name: string, signal?: AbortSignal) =>
      fetch(`http://127.0.0.1:${port}/${name}`, signal ? { signal } : {}),
    close: () => {
      finish.resolve();
      return new Promise((resolve) => {
        server.close(resolve);
      });
    },
  };
}

describe('turns of requests to a listening server', () => {
  it('gives back the place of a client that left, waiting or running', async () => {
    const server = await served(30);
    try {
      const [running, waiting] = [new AbortController(), new AbortController()];
      const first = server.ask('first', running.signal).catch(() => 'left');
      await server.started('first');
      const second = server.ask('second', waiting.signal).catch(() => 'left');
      await server.started('asked second');
      waiting.abort();
      expect(await second).toBe('left');
      const third = server.ask('third');
      await server.started('asked third');
      running.abort();
      expect(await first).toBe('left');
      await server.started('third');
      server.finish();
      expect((await third).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it('answers both the running and the waiting request when the server stops', async () => {
    const server = await served(30);
    try {
      const running = server.ask('running');
      await server.started('running');
      const waiting = server.ask('waiting');
      await server.started('asked waiting');
      expect(await server.turns.drain()).toBe(true);
      expect((await running).status).toBe(503);
      expect((await waiting).status).toBe(503);
      expect((await server.ask('late')).status).toBe(503);
    } finally {
      await server.close();
    }
  });

  it('refuses a request whose turn does not come in time', async () => {
    const server = await served(0.2);
    try {
      const running = server.ask('running');
      await server.started('running');
      expect((await server.ask('waiting')).status).toBe(429);
      server.finish();
      expect((await running).status).toBe(200);
    } finally {
      await server.close();
    }
  });
});
