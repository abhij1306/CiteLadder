import { useState } from 'react';

import { useAnswerDialog } from '@/components/runs/answer-link';
import { Absence } from '@/components/ui/absence';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { Drawer } from '@/components/ui/drawer';
import { EngineBrandMark } from '@/components/ui/engine-mark';
import { Inline } from '@/components/ui/layout';
import { Pressable } from '@/components/ui/pressable';
import { StatusMark, type StatusTone } from '@/components/ui/status-mark';
import { TableCell, TableCellLines, TableRow } from '@/components/ui/table';
import { TextLink } from '@/components/ui/text-link';
import type { CommerceProductDetail } from '@citeladder/contracts/commerce-suite';
import { useDisplayTimeZone } from '@/lib/display-timezone';
import { formatCount, formatDisplayDate } from '@/lib/format';
import { engineOutcomes, type ProductRun } from '@/lib/products/prompt-outcomes';
import { useEngineCatalog } from '@/lib/providers/engines';

import { meanValue, rateValue } from './product-values';

type Detail = Readonly<{ detail: CommerceProductDetail }>;

const OUTCOME_TONE: Record<ProductRun['outcome'], StatusTone> = {
  won: 'positive',
  lost: 'negative',
  unranked: 'info',
};

const newestRuns = ({ answers, answer_total }: CommerceProductDetail) =>
  answers.length < answer_total
    ? `Newest ${formatCount(answers.length)} of ${formatCount(answer_total)} runs`
    : undefined;

function EngineName({ engine }: Readonly<{ engine: string }>) {
  const engines = useEngineCatalog();
  return (
    <Inline as="span" gap="item">
      <EngineBrandMark engine={engine} />
      {engines.label(engine)}
    </Inline>
  );
}

const ENGINE_COLUMNS: readonly DataTableColumn[] = [
  { key: 'engine', label: 'Engine', kind: 'identity' },
  { key: 'named', label: 'Named in', kind: 'number', hint: 'Runs that named it.' },
  { key: 'won', label: 'Won', kind: 'number', hint: 'Runs that ranked it first.' },
  {
    key: 'lost',
    label: 'Lost',
    kind: 'number',
    priority: 'low',
    hint: 'Runs that ranked another product first.',
  },
  { key: 'win', label: 'Win rate', kind: 'number' },
  { key: 'position', label: 'Position', kind: 'number' },
];

export function EngineOutcomes({ detail }: Detail) {
  const rows = engineOutcomes(detail.answers);
  return (
    <DataTable
      title="By engine"
      description={newestRuns(detail)}
      columns={ENGINE_COLUMNS}
      state={
        rows.length
          ? undefined
          : { kind: 'empty', inline: true, message: 'No engine named it in this window.' }
      }
    >
      {rows.map((row) => (
        <TableRow key={row.engine}>
          <TableCell>
            <EngineName engine={row.engine} />
          </TableCell>
          <TableCell numeric>{formatCount(row.named)}</TableCell>
          <TableCell numeric>{formatCount(row.won)}</TableCell>
          <TableCell numeric>{formatCount(row.lost)}</TableCell>
          <TableCell numeric>{rateValue(row.winRate)}</TableCell>
          <TableCell numeric>{meanValue(row.position)}</TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

const PROMPT_COLUMNS: readonly DataTableColumn[] = [
  { key: 'prompt', label: 'Prompt', kind: 'identity' },
  { key: 'visibility', label: 'Visibility', kind: 'number' },
  { key: 'appearances', label: 'Named in', kind: 'number', priority: 'low' },
  { key: 'win', label: 'Win rate', kind: 'number' },
  { key: 'position', label: 'Position', kind: 'number' },
];

type PromptRow = CommerceProductDetail['prompts'][number];
const promptKey = (row: PromptRow) => row.prompt_id ?? row.text;
const runKey = (run: ProductRun) => run.prompt_id ?? run.prompt_text;

export function ProductPrompts({ detail }: Detail) {
  const [openedKey, setOpenedKey] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const opened = detail.prompts.find((row) => promptKey(row) === openedKey);
  const open = (row: PromptRow) => {
    setOpenedKey(promptKey(row));
    setDrawerOpen(true);
  };
  return (
    <>
      <DataTable
        paging={{ noun: 'prompts' }}
        title="Prompts"
        columns={PROMPT_COLUMNS}
        state={
          detail.prompts.length
            ? undefined
            : { kind: 'empty', inline: true, message: 'No prompt named it in this window.' }
        }
      >
        {detail.prompts.map((row) => (
          <TableRow key={promptKey(row)} onOpen={() => open(row)}>
            <TableCell>
              <TableCellLines
                primary={
                  <Pressable aria-haspopup="dialog" onClick={() => open(row)}>
                    {row.text}
                  </Pressable>
                }
              />
            </TableCell>
            <TableCell numeric>{rateValue(row.visibility)}</TableCell>
            <TableCell numeric>
              {formatCount(row.appearances)} of {formatCount(row.executions)}
            </TableCell>
            <TableCell numeric>{rateValue(row.win_rate)}</TableCell>
            <TableCell numeric>{meanValue(row.position)}</TableCell>
          </TableRow>
        ))}
      </DataTable>
      {opened ? (
        <Drawer
          open={drawerOpen}
          onOpenChange={setDrawerOpen}
          title={opened.text}
          eyebrow={detail.product.name}
        >
          <PromptAnswers
            prompt={opened}
            answers={detail.answers.filter((run) => runKey(run) === openedKey)}
            loaded={detail.answers.length}
          />
        </Drawer>
      ) : null}
    </>
  );
}

const ANSWER_COLUMNS: readonly DataTableColumn[] = [
  { key: 'date', label: 'Date', kind: 'date', order: 'descending' },
  { key: 'engine', label: 'Engine', width: 'category' },
  { key: 'rank', label: 'Rank', kind: 'status', hint: 'Its rank in that answer.' },
];

function PromptAnswers({
  prompt,
  answers,
  loaded,
}: Readonly<{ prompt: PromptRow; answers: CommerceProductDetail['answers']; loaded: number }>) {
  const engines = useEngineCatalog();
  const timeZone = useDisplayTimeZone();
  const dialog = useAnswerDialog();
  const openAnswer = (run: ProductRun) =>
    dialog.open({
      id: run.task_id,
      prompt_text: run.prompt_text,
      prompt_id: run.prompt_id,
    });
  return (
    <>
      <DataTable
        paging={{ noun: 'answers' }}
        label="Answers"
        description={
          answers.length && answers.length < prompt.appearances
            ? `Newest ${formatCount(answers.length)} of ${formatCount(prompt.appearances)} answers`
            : undefined
        }
        columns={ANSWER_COLUMNS}
        state={
          answers.length
            ? undefined
            : {
                kind: 'empty',
                inline: true,
                message: prompt.appearances
                  ? `Not in the newest ${formatCount(loaded)} answers.`
                  : 'No answer named it in this window.',
              }
        }
      >
        {answers.map((run) => (
          <TableRow key={run.task_id} onOpen={() => openAnswer(run)}>
            <TableCell>
              <TextLink asChild underline="hover">
                <Pressable
                  aria-haspopup="dialog"
                  aria-label={`Open the ${engines.label(run.engine)} answer from ${formatDisplayDate(run.completed_at, timeZone)}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    openAnswer(run);
                  }}
                  box="target-shrink"
                >
                  {formatDisplayDate(run.completed_at, timeZone)}
                </Pressable>
              </TextLink>
            </TableCell>
            <TableCell>
              <EngineName engine={run.engine} />
            </TableCell>
            <TableCell>
              {run.rank === null ? (
                <Absence state="none" label="Unranked" />
              ) : (
                <StatusMark tone={OUTCOME_TONE[run.outcome]}>#{run.rank}</StatusMark>
              )}
            </TableCell>
          </TableRow>
        ))}
      </DataTable>
      {dialog.dialog}
    </>
  );
}
