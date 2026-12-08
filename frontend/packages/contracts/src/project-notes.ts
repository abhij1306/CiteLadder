import { z } from 'zod';

export const PROJECT_NOTE_MAX_LENGTH = 280;

export const projectNoteInputSchema = z.object({
  noted_on: z.iso.date(),
  text: z.string().trim().min(1).max(PROJECT_NOTE_MAX_LENGTH),
});

export const projectNoteSchema = projectNoteInputSchema.extend({
  id: z.uuid(),
  author_email: z.string().nullable(),
  created_at: z.iso.datetime({ offset: true }),
});

export const projectNoteListSchema = z.object({
  items: z.array(projectNoteSchema),
});

export type ProjectNote = z.infer<typeof projectNoteSchema>;
export type ProjectNoteInput = z.input<typeof projectNoteInputSchema>;
