import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { strictValidate } from './validation.ts';

const row = z.strictObject({ id: z.number(), note: z.string().nullable() });
const schema = z.strictObject({
  total: z.number(),
  rows: z.array(row),
  latest: row.nullable(),
  state: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('idle') }),
    z.strictObject({ kind: z.literal('failed'), code: z.enum(['timeout', 'refused']) }),
  ]),
  counts: z.partialRecord(z.enum(['open', 'done']), z.number()),
});
const answer = {
  total: 1,
  rows: [{ id: 1, note: null }],
  latest: { id: 2, note: 'a' },
  state: { kind: 'failed', code: 'timeout' },
  counts: { open: 1 },
};
const read = (data: unknown) => strictValidate(schema, data, 'answer');

describe('an answer of a newer API', () => {
  it('is read without the keys this release does not know, at every depth', () => {
    const newer = {
      ...answer,
      added: { deep: true },
      rows: [{ id: 1, note: null, added: 1 }],
      latest: { id: 2, note: 'a', added: 1, other: 2 },
      state: { kind: 'failed', code: 'timeout', added: 1 },
      counts: { open: 1, added: 2 },
    };
    const sent = structuredClone(newer);
    expect(read(newer)).toEqual(answer);
    expect(newer).toEqual(sent);
  });

  it('checks the rules of a schema again once its unknown keys are gone', () => {
    const paired = row.refine(({ id, note }) => id > 0 || note === null, 'A note needs an id');
    expect(() => strictValidate(paired, { id: 0, note: 'a', added: 1 }, 'pair')).toThrow(
      'A note needs an id',
    );
  });

  it.each([
    ['a missing field', { ...answer, total: undefined }, 'total'],
    ['a wrong type', { ...answer, rows: [{ id: '1', note: null }] }, 'rows'],
    ['null where none was sent', { ...answer, rows: null }, 'rows'],
    ['an unknown value', { ...answer, state: { kind: 'failed', code: 'new' } }, 'code'],
    ['an unknown variant', { ...answer, state: { kind: 'new' } }, 'kind'],
  ])('is refused for %s, with or without unknown keys beside it', (_name, broken, field) => {
    expect(() => read(broken)).toThrow(field);
    expect(() => read({ ...broken, added: 1 })).toThrow(/API validation failure in answer/u);
  });
});
