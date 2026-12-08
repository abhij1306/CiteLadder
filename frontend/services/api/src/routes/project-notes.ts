import {
  projectNoteInputSchema,
  projectNoteListSchema,
  projectNoteSchema,
} from '@citeladder/contracts/project-notes';

import { readBody } from '../http/body.ts';
import { createProjectNote, deleteProjectNote, listProjectNotes } from '../projects/notes.ts';
import { defineDeleteRoute, defineGetRoute, definePostRoute } from './define.ts';

const uuid = { scalar: { kind: 'uuid' }, required: true } as const;
const projectPath = { project_id: uuid } as const;
const root = '/api/v1/projects/{project_id}/notes';
const notes = { family: 'project-notes', authorize: 'active-project' } as const;

export const projectNoteRoutes = [
  defineGetRoute({
    ...notes,
    path: root,
    params: { path: projectPath, query: {} },
    response: projectNoteListSchema,
    handle: ({ c, db }, { path }) =>
      listProjectNotes(db, {
        workspaceId: c.get('workspace').workspaceId,
        projectId: path.project_id,
      }),
  }),
  definePostRoute({
    ...notes,
    path: root,
    capability: 'write',
    status: 201,
    params: { path: projectPath, query: {} },
    body: projectNoteInputSchema,
    response: projectNoteSchema,
    handle: async ({ c, db }, { path }) =>
      createProjectNote(db, {
        scope: { workspaceId: c.get('workspace').workspaceId, projectId: path.project_id },
        authorUserId: c.get('user').id,
        input: await readBody(c, projectNoteInputSchema),
      }),
  }),
  defineDeleteRoute({
    ...notes,
    path: `${root}/{note_id}`,
    capability: 'write',
    params: { path: { ...projectPath, note_id: uuid }, query: {} },
    async handle({ c, db }, { path }) {
      await deleteProjectNote(
        db,
        { workspaceId: c.get('workspace').workspaceId, projectId: path.project_id },
        path.note_id,
      );
    },
  }),
];
