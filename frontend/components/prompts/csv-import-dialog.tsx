import { useMemo, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Download, X } from '@/lib/icons';
import type { MutationNotice as MutationNoticeData } from '@/lib/api/mutation-notice';
import {
  CsvImportFileInput,
  CsvImportPreview,
  CsvPreviewTable,
  CsvRowStatus,
  useCsvImportFile,
} from '@/components/ui/csv-import';
import { Dialog } from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import { Stack } from '@/components/ui/layout';
import type {
  PromptCheckRequest,
  PromptImportRowRequest,
} from '@citeladder/contracts/prompt-requests';
import { downloadCsv } from '@/lib/csv/download';
import {
  PROMPT_CSV_COLUMNS,
  PROMPT_CSV_SAMPLE_ROWS,
  parsePromptCsv,
  validRows,
  type ParsedCsv,
  type PromptCsvLimits,
} from '@/lib/prompts/csv';
import { Notice } from '@/components/ui/notice';

function downloadSample() {
  downloadCsv('prompts-sample.csv', PROMPT_CSV_COLUMNS, PROMPT_CSV_SAMPLE_ROWS);
}

export function CsvImportDialog({
  open,
  onOpenChange,
  onImport,
  onCheck,
  isImporting,
  error,
  limits,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImport: (rows: PromptImportRowRequest[]) => Promise<void> | void;
  onCheck: (rows: PromptCheckRequest['prompts']) => Promise<number[]>;
  isImporting?: boolean;
  error?: MutationNoticeData;
  limits: PromptCsvLimits;
}>) {
  const { fileName, inputRef, parsed, readError, reading, reset, selectFile } =
    useCsvImportFile<ParsedCsv>((raw) => parsePromptCsv(raw, limits));

  const importable = useMemo(() => (parsed ? validRows(parsed) : []), [parsed]);
  const importNoun = importable.length === 1 ? 'prompt' : 'prompts';

  const { unmatched, checking, failed, clear, check } = useUnmatchedRows(onCheck);
  const choose = async (file: File | undefined) => {
    const current = clear();
    const next = await selectFile(file);
    if (next) await check(next, current);
  };

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      clear();
      reset();
    }
    onOpenChange(next);
  };

  const submitting = useRef(false);
  const [submitted, setSubmitted] = useState(false);
  const confirm = async () => {
    if (importable.length === 0 || submitting.current) return;
    submitting.current = true;
    setSubmitted(true);
    try {
      await onImport(importable);
    } finally {
      submitting.current = false;
      setSubmitted(false);
    }
  };
  const importing = Boolean(isImporting) || submitted;

  return (
    <Dialog
      open={open}
      onOpenChange={handleOpenChange}
      title="Import prompts from CSV"
      description="Columns: topic, prompt."
      width="wide"
      footer={
        <>
          <Button variant="quiet" onClick={() => handleOpenChange(false)}>
            <Icon icon={X} />
            Cancel
          </Button>
          <Button
            pending={importing}
            pendingLabel="Importing…"
            variant="primary"
            onClick={confirm}
            disabled={
              importing ||
              reading ||
              checking ||
              importable.length === 0 ||
              Boolean(parsed?.errors.length)
            }
          >
            {`Import ${importable.length} ${importNoun}`}
          </Button>
        </>
      }
    >
      {error ? <Notice kind="mutation" notice={error} /> : null}

      <Stack gap="compact">
        <CsvImportFileInput inputRef={inputRef} onSelect={(file) => void choose(file)} />
        <Button variant="secondary" box="start" onClick={downloadSample}>
          <Icon icon={Download} />
          Download sample CSV
        </Button>
      </Stack>

      {readError ? <Notice tone="negative">{readError}</Notice> : null}

      <UnmatchedNotice count={unmatched.size} failed={failed} />

      {parsed && parsed.errors.length > 0 ? (
        <Notice tone="negative">{parsed.errors.join(' ')}</Notice>
      ) : null}

      <CsvImportPreview counts={parsedCounts(parsed)} fileName={fileName}>
        {parsed ? (
          <CsvPreviewTable
            label="Parsed rows"
            textLabel="Prompt"
            rows={flaggedFirst(parsed.rows, unmatched)}
            text={(row) => row.input.text}
            renderStatus={(row) => (
              <CsvRowStatus errors={row.errors} flagged={unmatched.has(row.line)} />
            )}
          />
        ) : null}
      </CsvImportPreview>
    </Dialog>
  );
}

function parsedCounts(parsed: ParsedCsv | null) {
  if (!parsed?.rows.length) return null;
  return {
    rows: parsed.rows.length,
    skipped: parsed.rows.filter((row) => row.errors.length > 0).length,
  };
}

function flaggedFirst<R extends { line: number }>(
  rows: readonly R[],
  flagged: ReadonlySet<number>,
) {
  return [...rows].sort((a, b) => Number(flagged.has(b.line)) - Number(flagged.has(a.line)));
}

type RowCheck =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'failed' }
  | { kind: 'done'; unmatched: ReadonlySet<number> };

const NONE: ReadonlySet<number> = new Set();

function useUnmatchedRows(onCheck: (rows: PromptCheckRequest['prompts']) => Promise<number[]>) {
  const [state, setState] = useState<RowCheck>({ kind: 'idle' });
  const latest = useRef(0);
  const clear = () => {
    setState({ kind: 'idle' });
    return ++latest.current;
  };
  const check = async (parsed: ParsedCsv, current: number) => {
    const ready = parsed.rows.filter((row) => row.errors.length === 0);
    if (ready.length === 0) return;
    setState({ kind: 'checking' });
    const next: RowCheck = await onCheck(
      ready.map(({ input }) => ({ text: input.text, topic: input.topic ?? '' })),
    ).then(
      (found) => ({
        kind: 'done',
        unmatched: new Set(found.flatMap((index) => ready[index]?.line ?? [])),
      }),
      () => ({ kind: 'failed' }),
    );
    if (current === latest.current) setState(next);
  };
  return {
    unmatched: state.kind === 'done' ? state.unmatched : NONE,
    checking: state.kind === 'checking',
    failed: state.kind === 'failed',
    clear,
    check,
  };
}

function UnmatchedNotice({ count, failed }: Readonly<{ count: number; failed: boolean }>) {
  if (failed)
    return (
      <Notice tone="warning">
        Couldn’t check these prompts against this brand’s products or topics. You can still import
        them.
      </Notice>
    );
  if (count === 0) return null;
  return (
    <Notice tone="warning">
      {count === 1
        ? '1 prompt doesn’t match this brand’s products or topics. Check it before importing.'
        : `${count} prompts don’t match this brand’s products or topics. Check them before importing.`}
    </Notice>
  );
}
