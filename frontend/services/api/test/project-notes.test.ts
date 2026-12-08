import { projectNoteListSchema, projectNoteSchema } from '@citeladder/contracts/project-notes';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { deleteProjectNote, listProjectNotes } from '../src/projects/notes.ts';
import { Fixtures, testDatabase } from './support.ts';
import { requests, tenant, type Tenant } from './traffic-fixtures.ts';

const db = testDatabase();
const fixtures = new Fixtures(db);
let t: Tenant;

beforeEach(async () => {
  t = await tenant(db, fixtures);
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const emailOf = async (userId: string) =>
  (await db.selectFrom('users').select('email').where('id', '=', userId).executeTakeFirstOrThrow())
    .email;

describe('project notes', () => {
  it('records the author and lists notes oldest first', async () => {
    const call = requests(db, t);
    const later = await call('notes', {
      method: 'POST',
      body: { noted_on: '2026-11-20', text: '  Launched the pricing page  ' },
    });
    const earlier = await call('notes', {
      method: 'POST',
      body: { noted_on: '2026-11-02', text: 'Switched CDN' },
    });
    const blank = await call('notes', {
      method: 'POST',
      body: { noted_on: '2026-11-03', text: '  ' },
    });
    const stored = await db
      .selectFrom('project_notes')
      .select('author_user_id')
      .where('id', '=', projectNoteSchema.parse(later.body).id)
      .executeTakeFirstOrThrow();
    const listed = projectNoteListSchema.parse((await call('notes')).body).items;
    expect([later.response.status, earlier.response.status, blank.response.status]).toEqual([
      201, 201, 422,
    ]);
    expect(stored.author_user_id).toBe(t.userId);
    expect(
      listed.map(({ noted_on, text, author_email }) => ({ noted_on, text, author_email })),
    ).toEqual([
      { noted_on: '2026-11-02', text: 'Switched CDN', author_email: await emailOf(t.userId) },
      {
        noted_on: '2026-11-20',
        text: 'Launched the pricing page',
        author_email: await emailOf(t.userId),
      },
    ]);
  });

  it('keeps notes inside the workspace that wrote them', async () => {
    const created = projectNoteSchema.parse(
      (
        await requests(db, t)('notes', {
          method: 'POST',
          body: { noted_on: '2026-11-20', text: 'Launched the pricing page' },
        })
      ).body,
    );
    const outsider = await tenant(db, fixtures);
    const foreignScope = { workspaceId: outsider.workspaceId, projectId: t.projectId };
    const foreignRead = await requests(db, outsider)('notes', { project: t.projectId });
    const foreignWrite = await requests(db, outsider)('notes', {
      method: 'POST',
      body: { noted_on: '2026-11-21', text: 'Not mine to write' },
      project: t.projectId,
    });
    const foreignDelete = await deleteProjectNote(db, foreignScope, created.id).catch(
      (error: { status?: number }) => error.status,
    );
    const scope = { workspaceId: t.workspaceId, projectId: t.projectId };
    expect([
      foreignRead.response.status,
      foreignWrite.response.status,
      foreignDelete,
      (await listProjectNotes(db, foreignScope)).items,
      (await listProjectNotes(db, scope)).items.map((note) => note.id),
    ]).toEqual([404, 404, 404, [], [created.id]]);
    await deleteProjectNote(db, scope, created.id);
    expect((await listProjectNotes(db, scope)).items).toEqual([]);
  });
});
