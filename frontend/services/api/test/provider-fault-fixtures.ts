import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { setLogSink } from '../src/logging.ts';

export const SECRET = 'credential-marker';
const RAW_TEXT = 'raw-provider-text';
const DEADLINE_MS = 300;
const refusal = JSON.stringify({ error: { code: 'refused', message: RAW_TEXT } });

type Reply = (response: ServerResponse) => void;
const answer =
  (status: number, body: string, headers: Record<string, string> = {}): Reply =>
  (response) =>
    response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(body);
const opened: Reply = (response) =>
  response.writeHead(200, { 'content-type': 'application/json' }).write('{"results":[{"url":');

const FAULTS = {
  slow: () => undefined,
  dropped: (response) => response.destroy(),
  stalled: opened,
  cut: (response) => {
    opened(response);
    setImmediate(() => response.destroy());
  },
  malformed: answer(200, `<html>${RAW_TEXT}</html>`),
  empty: answer(200, ''),
  changed: answer(200, JSON.stringify({ renamed: [{ text: RAW_TEXT }] })),
  error_inside: answer(200, refusal),
  revoked: answer(401, refusal),
  out_of_quota: answer(402, refusal),
  expired: answer(408, refusal),
  limited: answer(429, refusal),
  limited_long: answer(429, refusal, { 'retry-after': '3600' }),
  down: answer(503, refusal),
} satisfies Record<string, Reply>;
export type Fault = keyof typeof FAULTS;
const faults = Object.keys(FAULTS) as Fault[];
const hangs = (fault: Fault) => fault === 'slow' || fault === 'stalled';

function describe(error: unknown) {
  if (!(error instanceof Error)) return String(error);
  const facts = error as Error & { code?: unknown; retryable?: unknown; uncertain?: unknown };
  const named = error.name === 'Error' ? error.message : error.name;
  const code = typeof facts.code === 'string' ? facts.code : named;
  const status = 'status' in error && typeof error.status === 'number' ? ` ${error.status}` : '';
  return `${code}${status}${facts.retryable || facts.uncertain ? ' again' : ''}`;
}

export const allFaults = (outcome: string) =>
  Object.fromEntries(faults.map((fault) => [fault, outcome]));
export const leakedMarkers = (text: string) =>
  [SECRET, RAW_TEXT].filter((marker) => text.includes(marker));

export async function faultyProvider() {
  const server = createServer((request, response) => {
    request.resume();
    const reply = FAULTS[(request.url ?? '').slice(1) as Fault];
    reply(response);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  let lines: string[] = [];
  const restoreSink = setLogSink((line) => lines.push(line));
  const outside = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new Error('Outside hosts are blocked here'));
  const timeout = AbortSignal.timeout.bind(AbortSignal);

  function outcome(
    fault: Fault,
    call: (send: typeof fetch) => Promise<unknown>,
    before: (url: string) => unknown,
  ) {
    let sent = 0;
    const send: typeof fetch = async (input, init) => {
      const ready = before(String(input));
      if (ready !== undefined) return Response.json(ready);
      sent += 1;
      return outside(`http://127.0.0.1:${port}/${fault}`, init);
    };
    const counted = (result: string) => (sent > 1 ? `${result} (${sent} calls)` : result);
    return call(send)
      .then((value) => `answered ${JSON.stringify(value)}`, describe)
      .then(counted);
  }

  return {
    async run(
      call: (send: typeof fetch) => Promise<unknown>,
      before: (url: string) => unknown = () => undefined,
    ) {
      lines = [];
      const against = (chosen: Fault[]) =>
        Promise.all(
          chosen.map(async (fault) => [fault, await outcome(fault, call, before)] as const),
        );
      const answered = await against(faults.filter((fault) => !hangs(fault)));
      AbortSignal.timeout = (milliseconds) => timeout(Math.min(milliseconds, DEADLINE_MS));
      const hung = await against(faults.filter(hangs)).finally(() => {
        AbortSignal.timeout = timeout;
      });
      return { outcomes: Object.fromEntries([...hung, ...answered]), log: lines };
    },
    async logging<T>(call: () => Promise<T>) {
      lines = [];
      return { value: await call(), log: lines };
    },
    close() {
      globalThis.fetch = outside;
      setLogSink(restoreSink);
      server.closeAllConnections();
      return new Promise((resolve) => {
        server.close(resolve);
      });
    },
  };
}
