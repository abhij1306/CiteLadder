import { randomUUID } from 'node:crypto';

import {
  projectNoteSchema,
  type projectNoteInputSchema,
} from '@citeladder/contracts/project-notes';
import { sql } from 'kysely';
import type { z } from 'zod';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { ApiError } from '../errors.ts';

type NoteScope = Readonly<{ workspaceId: string; projectId: string }>;
type NoteInput = z.output<typeof projectNoteInputSchema>;

type NoteRow = {
  id: string;
  noted_on: string;
  text: string;
  author_email: string | null;
  created_at: Date;
};

function toNote(row: NoteRow) {
  return projectNoteSchema.parse({ ...row, created_at: row.created_at.toISOString() });
}

function notesQuery(db: Database, scope: NoteScope) {
  return db
    .selectFrom('project_notes as n')
    .leftJoin('users', 'users.id', 'n.author_user_id')
    .select([
      'n.id',
      sql<string>`to_char(n.noted_on, 'YYYY-MM-DD')`.as('noted_on'),
      'n.text',
      'users.email as author_email',
      'n.created_at',
    ])
    .where('n.workspace_id', '=', scope.workspaceId)
    .where('n.project_id', '=', scope.projectId);
}

export async function listProjectNotes(db: Database, scope: NoteScope) {
  const rows = await notesQuery(db, scope)
    .orderBy('n.noted_on', 'desc')
    .orderBy('n.created_at', 'desc')
    .limit(policy.visibility.trend_max_notes)
    .execute();
  return { items: rows.reverse().map(toNote) };
}

export async function createProjectNote(
  db: Database,
  {
    scope,
    authorUserId,
    input,
  }: Readonly<{ scope: NoteScope; authorUserId: string; input: NoteInput }>,
) {
  const id = randomUUID();
  await db
    .insertInto('project_notes')
    .values({
      id,
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      noted_on: input.noted_on,
      text: input.text,
      author_user_id: authorUserId,
      created_at: new Date(),
    })
    .execute();
  return toNote(await notesQuery(db, scope).where('n.id', '=', id).executeTakeFirstOrThrow());
}

export async function deleteProjectNote(db: Database, scope: NoteScope, noteId: string) {
  const deleted = await db
    .deleteFrom('project_notes')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', noteId)
    .executeTakeFirst();
  if (deleted.numDeletedRows === 0n) throw new ApiError(404, 'Note not found');
}
