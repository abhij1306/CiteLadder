import { useState } from 'react';

import { ExpandToggle } from '@/components/ui/expand-toggle';
import { FactList, type Fact } from '@/components/ui/facts';
import { LongText } from '@/components/ui/long-text';
import { StatusMark } from '@/components/ui/status-mark';
import { Text } from '@/components/ui/typography';
import { hasHidden, markHidden } from '@/lib/agent/hidden-characters';
import { formatCount } from '@/lib/format';

type Row = Readonly<{ label: string; value: string; flagged?: boolean }>;

const ROWS_MAX = 20;
const FIRST_ROWS = 12;
const LAST_ROWS = 4;

function fact(row: Row, index: number): Fact {
  return {
    key: `row:${index}`,
    label: row.flagged ? <StatusMark tone="warning">Check</StatusMark> : markHidden(row.label),
    value: <LongText>{markHidden(row.value)}</LongText>,
  };
}

const always = (row: Row, index: number, count: number) =>
  row.flagged || index < FIRST_ROWS || index >= count - LAST_ROWS;

export function ProposalRows({ rows }: Readonly<{ rows: readonly Row[] }>) {
  const [open, setOpen] = useState(false);
  const kept = rows.map((row, index) => always(row, index, rows.length));
  const hidden = rows.length > ROWS_MAX ? kept.filter((shown) => !shown).length : 0;
  const shown = rows.flatMap((row, index) =>
    hidden === 0 || open || kept[index] ? [fact(row, index)] : [],
  );
  return (
    <>
      <FactList layout="detail" facts={shown} />
      {hidden > 0 ? (
        <ExpandToggle open={open} onToggle={() => setOpen(!open)}>
          {open
            ? 'Show fewer rows'
            : `Show all ${formatCount(rows.length)} rows, ${formatCount(hidden)} hidden`}
        </ExpandToggle>
      ) : null}
      {rows.some((row) => hasHidden(row.label) || hasHidden(row.value)) ? (
        <Text as="p" variant="caption">
          Codes such as [U+200B] mark characters that are normally invisible.
        </Text>
      ) : null}
    </>
  );
}
