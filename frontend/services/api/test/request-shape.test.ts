import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { onError } from '../src/errors.ts';
import { readBody } from '../src/http/body.ts';

const app = new Hono();
app.onError(onError);
app.post('/strict', async (c) =>
  c.json(await readBody(c, z.strictObject({ ids: z.array(z.uuid()).optional() }))),
);

const windowBody = z.strictObject({
  start: z.iso.date(),
  end: z.iso.date(),
  mode: z.enum(['brief', 'full']),
});
app.post('/window', async (c) => c.json(await readBody(c, windowBody)));

const send = (path: string, body: string) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body });

async function refusal(body: unknown, path = '/strict') {
  const response = await send(path, typeof body === 'string' ? body : JSON.stringify(body));
  const text = await response.text();
  const { error } = JSON.parse(text) as {
    error: {
      message: string;
      details?: { errors: { loc: string[]; type: string }[]; errors_omitted?: number };
    };
  };
  return { status: response.status, bytes: Buffer.byteLength(text), error };
}

it('names each unknown field of a small body', async () => {
  const { status, error } = await refusal({ first: 1, second: 2 });
  expect(status).toBe(422);
  expect(error.details).toEqual({
    errors: [
      { loc: ['first'], message: 'Unrecognized keys: "first", "second"', type: 'extra_forbidden' },
      { loc: ['second'], message: 'Unrecognized keys: "first", "second"', type: 'extra_forbidden' },
    ],
  });
});

it.each([
  [
    'many short unknown fields',
    Object.fromEntries(Array.from({ length: 2300 }, (_, i) => [`k${i}`, 0])),
    2200,
  ],
  [
    'long unknown fields',
    Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`${i}`.padEnd(10_000, 'x'), 0])),
    100,
  ],
  ['many wrongly typed items', { ids: Array.from({ length: 19_000 }, () => 0) }, 18_900],
])('keeps the refusal of %s small and says how many it left out', async (_case, body, omitted) => {
  const { status, bytes, error } = await refusal(body);
  expect(status).toBe(422);
  expect(error.details?.errors).toHaveLength(100);
  expect(error.details?.errors_omitted).toBe(omitted);
  expect(bytes).toBeLessThan(80_000);
});

it('refuses a body with too many values before validating it', async () => {
  const { status, error } = await refusal({ ids: Array.from({ length: 20_000 }, () => [0]) });
  expect([status, error.message]).toEqual([413, 'Request body holds more than 20000 values']);
});

const WINDOW = { start: '2026-07-01', end: '2026-07-28', mode: 'full' };
it.each([
  ['a malformed date', { ...WINDOW, start: 'bad' }, ['start'], 'date_parsing'],
  ['an impossible date', { ...WINDOW, start: '2026-02-30' }, ['start'], 'date_parsing'],
  ['a time of day', { ...WINDOW, start: '2026-07-01T12:00:00Z' }, ['start'], 'date_parsing'],
  ['a null date', { ...WINDOW, start: null }, ['start'], 'date_type'],
  ['a missing choice', { start: WINDOW.start, end: WINDOW.end }, ['mode'], 'missing'],
  ['an unknown field', { ...WINDOW, extra: 1 }, ['extra'], 'extra_forbidden'],
  ['no body', '', [], 'missing'],
  ['a null body', 'null', [], 'missing'],
  ['broken JSON', '{', ['1'], 'json_invalid'],
])('names the field and the reason for %s', async (_case, body, loc, type) => {
  const { status, error } = await refusal(body, '/window');
  expect(status).toBe(422);
  expect(error.details?.errors).toMatchObject([{ loc, type }]);
});

it('reads an ISO midnight as its calendar day', async () => {
  const body = { ...WINDOW, start: '2026-07-01T00:00:00Z', end: '2026-07-28T00:00:00+05:30' };
  const response = await send('/window', JSON.stringify(body));
  expect(await response.json()).toEqual(WINDOW);
});
