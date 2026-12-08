import { mutationOptions, queryOptions, type QueryClient } from '@tanstack/react-query';

import {
  projectNoteListSchema,
  projectNoteSchema,
  type ProjectNoteInput,
} from '@citeladder/contracts/project-notes';
import { strictValidate } from '@citeladder/contracts/validation';

import { apiClient } from './client';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';

const notesPath = (scope: ProjectScope) => `/projects/${scope.projectId}/notes`;

export const projectNoteQueries = {
  list: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.projectNotes.list(scope),
      queryFn: async ({ signal }) =>
        strictValidate(
          projectNoteListSchema,
          await apiClient.get(notesPath(scope), { signal, workspaceId: scope.workspaceId }),
          'project-notes',
        ),
    }),
};

const refreshNotes = (client: QueryClient) =>
  client.invalidateQueries({ queryKey: queryKeys.projectNotes.all });

export const projectNoteMutations = {
  create: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: async (input: ProjectNoteInput) =>
        strictValidate(
          projectNoteSchema,
          await apiClient.post<unknown>(notesPath(scope), input, {
            workspaceId: scope.workspaceId,
          }),
          'project-notes.create',
        ),
      // oxlint-disable-next-line max-params
      onSuccess: (_note, _input, _result, { client }) => refreshNotes(client),
    }),
  delete: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (noteId: string) =>
        apiClient.delete<void>(`${notesPath(scope)}/${noteId}`, {
          workspaceId: scope.workspaceId,
        }),
      // oxlint-disable-next-line max-params
      onSuccess: (_data, _noteId, _result, { client }) => refreshNotes(client),
    }),
};
