import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { PROJECT_NOTE_MAX_LENGTH, type ProjectNote } from '@citeladder/contracts/project-notes';
import { Button, IconButton } from '@/components/ui/button';
import { ClampText } from '@/components/ui/clamp-text';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { DateField } from '@/components/ui/date-field';
import { Icon } from '@/components/ui/icon';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Stack } from '@/components/ui/layout';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { TableActionsCell, TableCell, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { dayInZone } from '@/components/settings/api-key-expiry';
import { projectNoteMutations, projectNoteQueries } from '@/lib/api/project-notes';
import { useDisplayTimeZone } from '@/lib/display-timezone';
import { formatWindowDate } from '@/lib/format';
import { Plus, Trash2 } from '@/lib/icons';
import { isIsoDay } from '@/lib/iso-day';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { useWorkspaceCapability } from '@/lib/project/project-context';

function NoteForm({
  day,
  onDay,
  text,
  onText,
}: Readonly<{
  day: string;
  onDay: (day: string) => void;
  text: string;
  onText: (text: string) => void;
}>) {
  const dayError = day === '' || isIsoDay(day) ? undefined : 'Enter a date as YYYY-MM-DD';
  return (
    <Stack gap="workspace">
      <Field label="Date" required error={dayError}>
        {(props) => (
          <DateField
            id={props.id}
            aria-describedby={props['aria-describedby']}
            aria-invalid={props['aria-invalid']}
            value={day}
            onChange={onDay}
          />
        )}
      </Field>
      <Field label="Note" required count={{ used: text.length, max: PROJECT_NOTE_MAX_LENGTH }}>
        {(props) => (
          <Textarea
            {...props}
            rows={2}
            maxLength={PROJECT_NOTE_MAX_LENGTH}
            value={text}
            onChange={(event) => onText(event.target.value)}
          />
        )}
      </Field>
    </Stack>
  );
}

function NoteRows({
  notes,
  onDelete,
}: Readonly<{ notes: readonly ProjectNote[]; onDelete: ((note: ProjectNote) => void) | null }>) {
  if (!notes.length) return null;
  return (
    <DataTable
      paging={{ noun: 'notes' }}
      label="Notes"
      columns={onDelete ? COLUMNS : COLUMNS.slice(0, -1)}
    >
      {[...notes].reverse().map((note) => (
        <TableRow key={note.id}>
          <TableCell>{formatWindowDate(note.noted_on)}</TableCell>
          <TableCell>
            <ClampText tooltip={note.text}>{note.text}</ClampText>
          </TableCell>
          <TableCell>
            <ClampText tooltip={note.author_email ?? 'Former member'}>
              {note.author_email ?? 'Former member'}
            </ClampText>
          </TableCell>
          {onDelete ? (
            <TableActionsCell>
              <IconButton
                icon={Trash2}
                variant="danger"
                label={`Delete note from ${formatWindowDate(note.noted_on)}`}
                onClick={() => onDelete(note)}
              />
            </TableActionsCell>
          ) : null}
        </TableRow>
      ))}
    </DataTable>
  );
}

const COLUMNS: readonly DataTableColumn[] = [
  { key: 'date', label: 'Date', kind: 'date' },
  { key: 'note', label: 'Note', kind: 'identity' },
  { key: 'author', label: 'Added by', priority: 'low' },
  { key: 'manage', label: 'Manage', kind: 'actions', width: 'rowActions', hideLabel: true },
];

function NotesDialog({ onClose }: Readonly<{ onClose: () => void }>) {
  const scope = useProjectScope();
  const mayWrite = useWorkspaceCapability('write');
  const timeZone = useDisplayTimeZone();
  const notes = useQuery(projectNoteQueries.list(scope));
  const create = useMutation(projectNoteMutations.create(scope));
  const remove = useMutation(projectNoteMutations.delete(scope));
  const [day, setDay] = useState(() => dayInZone(new Date(), timeZone));
  const [text, setText] = useState('');
  const ready = isIsoDay(day) && text.trim() !== '';
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="Notes"
      width="wide"
      footer={
        mayWrite ? (
          <Button
            variant="primary"
            pending={create.isPending}
            disabled={!ready}
            onClick={() =>
              create.mutate(
                { noted_on: day, text },
                {
                  onSuccess: (_note, sent) =>
                    setText((draft) => (draft === sent.text ? '' : draft)),
                },
              )
            }
          >
            <Icon icon={Plus} />
            Add note
          </Button>
        ) : undefined
      }
    >
      {mayWrite ? <NoteForm day={day} onDay={setDay} text={text} onText={setText} /> : null}
      <Notice kind="mutation" error={create.error} act="add the note" />
      <Notice kind="mutation" error={remove.error} act="delete the note" />
      {notes.isError ? (
        <Notice
          kind="read"
          {...readErrorProps(notes)}
          title="Couldn't load the notes"
          fallback="The request failed or timed out."
        />
      ) : null}
      <NoteRows
        notes={notes.data?.items ?? []}
        onDelete={mayWrite ? (note) => remove.mutate(note.id) : null}
      />
    </Dialog>
  );
}

export function ChartNotesAction() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        Notes
      </Button>
      {open ? <NotesDialog onClose={() => setOpen(false)} /> : null}
    </>
  );
}
