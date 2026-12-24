import { expect, it } from 'vitest';

import { createModelGateway } from '../src/models/gateway.ts';
import { runMetered } from '../src/models/meter-scope.ts';

const settings = {
  apiKey: 'test-only',
  baseUrl: 'https://model.example/v1',
  model: 'test-model',
  timeoutSeconds: 2,
  maxOutputTokens: 2000,
  attempts: 1,
  baseDelaySeconds: 0,
  maxDelaySeconds: 0,
};
const text = 'data: {"choices":[{"delta":{"content":"Half"}}]}\n\n';
const done = 'data: [DONE]\n\n';

it.each([
  ['ends', `${text}${done}`, 'Half'],
  ['stops without an end', text, 'connection'],
  ['carries an error', `${text}data: {"error":{"message":"overloaded"}}\n\n${done}`, 'connection'],
])('settles a streamed reply that %s', async (_, sse, expected) => {
  const headers = { 'content-type': 'text/event-stream' };
  const outcome = await runMetered({ workspaceId: 'test-workspace', feature: 'agent' }, () =>
    createModelGateway(settings, {
      fetch: async () => new Response(sse, { headers }),
      sleep: async () => {},
    })
      .complete('s', 'u', undefined, () => {})
      .then(
        (reply) => reply.content,
        (error: { code: string }) => error.code,
      ),
  );
  expect(outcome).toBe(expected);
});
