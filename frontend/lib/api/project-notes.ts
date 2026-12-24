import { mutationOptions, queryOptions, type QueryClient } from '@tanstack/react-query';

import {
  projectNoteListSchema,
  projectNoteSchema,
  type ProjectNoteInput,
} from '@citeladder/contracts/project-notes';

import { apiClient } from './client';
import { expecting } from './request';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';
import { afterMutation } from './mutation-callbacks';

const notesPath = (scope: ProjectScope) => `/projects/${scope.projectId}/notes`;

export const projectNoteQueries = {
  list: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.projectNotes.list(scope),
      queryFn: async ({ signal }) =>
        expecting(projectNoteListSchema, 'project-notes').get(notesPath(scope), {
          signal,
          workspaceId: scope.workspaceId,
        }),
    }),
};

const refreshNotes = (client: QueryClient) =>
  client.invalidateQueries({ queryKey: queryKeys.projectNotes.all });

export const projectNoteMutations = {
  create: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: async (input: ProjectNoteInput) =>
        expecting(projectNoteSchema, 'project-notes.create').post(notesPath(scope), input, {
          workspaceId: scope.workspaceId,
        }),
      onSuccess: afterMutation(({ client }) => refreshNotes(client)),
    }),
  delete: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (noteId: string) =>
        apiClient.delete<void>(`${notesPath(scope)}/${noteId}`, {
          workspaceId: scope.workspaceId,
        }),
      onSuccess: afterMutation(({ client }) => refreshNotes(client)),
    }),
};
