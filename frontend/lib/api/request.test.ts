import { http, HttpResponse, type JsonBodyType } from 'msw';
import { afterAll, afterEach, beforeAll, expect, it } from 'vite-plus/test';
import { z } from 'zod';

import { mswServer } from '@/test/msw-server';
import { expecting, scoped } from './request';

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => mswServer.resetHandlers());
afterAll(() => mswServer.close());

const prompt = expecting(z.strictObject({ id: z.number() }), 'prompts.read');
const input = { text: 'a' };
const options = { workspaceId: 'w1', idempotencyKey: 'press-1' };

function server(answer: JsonBodyType) {
  const sent: unknown[] = [];
  mswServer.use(
    http.all('/api/v1/prompts', async ({ request }) => {
      const body = await request.text();
      const { method, headers } = request;
      sent.push([method, body, headers.get('X-Workspace-Id'), headers.get('Idempotency-Key')]);
      return HttpResponse.json(answer);
    }),
  );
  return sent;
}

it.each([
  ['GET', '', 'press-1', () => prompt.get('/prompts', options)],
  ['DELETE', '', 'press-1', () => prompt.delete('/prompts', options)],
  ['POST', '{"text":"a"}', 'press-1', () => prompt.post('/prompts', input, options)],
  ['PUT', '{"text":"a"}', 'press-1', () => prompt.put('/prompts', input, options)],
  ['PATCH', '{"text":"a"}', 'press-1', () => prompt.patch('/prompts', input, options)],
  [
    'POST',
    '{"text":"a"}',
    expect.stringMatching(/^[\da-f-]{36}$/),
    () => prompt.start('/prompts', input, options),
  ],
])(
  'sends %s %s with key %s and names the read whose answer is wrong',
  async (method, body, key, send) => {
    const sent = server({ id: 1, added: 'later' });
    await expect(send()).resolves.toEqual({ id: 1 });
    expect(sent).toEqual([[method, body, 'w1', key]]);
    server({ id: 'one' });
    await expect(send()).rejects.toThrow(
      /^API validation failure in prompts\.read: [^]*expected number/,
    );
  },
);

it('keeps the abort signal a caller sets beside the workspace', () => {
  const { signal } = new AbortController();
  const scope = { projectId: 'p1', workspaceId: 'w1' };
  expect({ signal, ...scoped(scope) }).toStrictEqual({ signal, workspaceId: 'w1' });
  expect(scoped(scope, signal)).toStrictEqual({ signal, workspaceId: 'w1' });
});
