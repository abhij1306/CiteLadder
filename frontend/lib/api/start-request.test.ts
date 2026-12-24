import { delay, http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vite-plus/test';

import { mswServer } from '@/test/msw-server';
import { noteNewestStart, postStart } from './start-request';

const answers = {
  lost: () => HttpResponse.error(),
  lostLater: () => delay(50).then(() => HttpResponse.error()),
  refused: 409,
  unavailable: 503,
  started: 201,
};
type Answer = keyof typeof answers;

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => {
  vi.useRealTimers();
  mswServer.resetHandlers();
});
afterAll(() => mswServer.close());

function server(path: string, planned: Answer[]) {
  const keys: (string | null)[] = [];
  mswServer.use(
    http.post(`/api/v1${path}`, ({ request }) => {
      keys.push(request.headers.get('Idempotency-Key'));
      const answer = answers[planned.shift() ?? 'started'];
      return typeof answer === 'function' ? answer() : HttpResponse.json({}, { status: answer });
    }),
  );
  return keys;
}

const press = (path: string, body: unknown = {}, workspaceId = 'w1') =>
  postStart(path, body, { workspaceId }).catch(() => undefined);

const samePress = ([first, second]: (string | null)[]) => first !== null && first === second;

it.each([
  ['lost', true],
  ['unavailable', true],
  ['refused', true],
  ['started', false],
] as const)('after a %s answer the next press keeps its key: %s', async (answer, kept) => {
  const path = `/after-${answer}`;
  const keys = server(path, [answer]);
  await press(path);
  await press(path);
  expect(keys).toHaveLength(2);
  expect(samePress(keys)).toBe(kept);
});

it('shares one key between two presses at once', async () => {
  const keys = server('/twice', []);
  await Promise.all([press('/twice'), press('/twice')]);
  expect(samePress(keys)).toBe(true);
});

it('keeps the key when only the first of two presses at once is answered', async () => {
  const keys = server('/half', ['started', 'lostLater']);
  await Promise.all([press('/half'), press('/half')]);
  await press('/half');
  await press('/half');
  expect(keys[2]).toBe(keys[0]);
  expect(keys[3]).not.toBe(keys[0]);
});

it('keeps the key when a refusal follows a lost answer', async () => {
  const keys = server('/refused-later', ['lost', 'refused']);
  for (let attempt = 0; attempt < 4; attempt += 1) await press('/refused-later');
  expect(keys.slice(1, 3)).toEqual([keys[0], keys[0]]);
  expect(keys[3]).not.toBe(keys[0]);
});

it('counts the two minutes from the lost answer, not from the press', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const keys: (string | null)[] = [];
  mswServer.use(
    http.post('/api/v1/slow', ({ request }) => {
      keys.push(request.headers.get('Idempotency-Key'));
      vi.setSystemTime(Date.now() + 200_000);
      return HttpResponse.error();
    }),
  );
  await press('/slow');
  await press('/slow');
  expect(samePress(keys)).toBe(true);
});

it('takes a new key for changed settings and for another workspace', async () => {
  const keys = server('/changed', ['lost', 'lost', 'lost']);
  await press('/changed', { repetitions: 1 });
  await press('/changed', { repetitions: 2 });
  await press('/changed', { repetitions: 1 }, 'w2');
  expect(new Set(keys).size).toBe(3);
});

it('starts anew when the lost answer is more than two minutes old', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const keys = server('/old', ['lost', 'lost']);
  await press('/old');
  vi.setSystemTime(Date.now() + 90_000);
  await press('/old');
  vi.setSystemTime(Date.now() + 121_000);
  await press('/old');
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});

it('starts anew once a fresh read shows the run that started', async () => {
  const keys = server('/audits', ['lost', 'lost', 'lost', 'lost']);
  const list = { path: '/audits', workspaceId: 'w1', projectId: 'p1' };
  const run = () => press('/audits', { project_id: 'p1' });
  noteNewestStart(list, 'earlier-run');
  await run();
  noteNewestStart(list, 'earlier-run');
  noteNewestStart({ ...list, projectId: 'p2' }, 'run-of-another-project');
  const unanswered = run();
  noteNewestStart(list, 'started-run');
  await unanswered;
  await run();
  noteNewestStart(list, 'started-run');
  await run();
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).toBe(keys[0]);
  expect(keys[3]).not.toBe(keys[0]);
});
