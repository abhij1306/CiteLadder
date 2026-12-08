import { scopedKeys, type ProjectScope } from './scope';

const projectNotes = scopedKeys('project-notes');
export const projectNoteKeys = {
  ...projectNotes,
  list: (scope: ProjectScope) => projectNotes.read('list', scope),
};
