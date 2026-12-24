import { Fragment, useState } from 'react';
import type {
  PerceptionQuote,
  PerceptionResponse,
} from '@citeladder/contracts/visibility-perception';

import { AnswerLink } from '@/components/runs/answer-link';
import { Absence } from '@/components/ui/absence';
import { DataTable, type DataTableColumn, type DataTableState } from '@/components/ui/data-table';
import { ExpandToggle } from '@/components/ui/expand-toggle';
import { useShownSpan } from '@/components/ui/data-table-fit';
import { EngineCell } from '@/components/ui/engine-mark';
import { StatusMark } from '@/components/ui/status-mark';
import { TableCell, TableRow } from '@/components/ui/table';
import { Tag } from '@/components/ui/tag';
import { Text } from '@/components/ui/typography';
import { Inline } from '@/components/ui/layout';
import { PolaritySplit } from '@/components/ui/polarity-bars';
import { formatCount } from '@/lib/format';
import { stringListUrlCodec, useUrlState } from '@/lib/navigation/url-state';
import {
  categoryShare,
  filterCategories,
  SMALL_SAMPLE,
  sortCategories,
  type BreakdownNarrowing,
  type CategorySort,
} from '@/lib/visibility/perception';
import { toggledKeys } from '@/lib/use-open-rows';

type Category = PerceptionResponse['entities'][number]['categories'][number];

export function AttributeTable({
  categories,
  narrowing,
  empty,
}: Readonly<{
  categories: readonly Category[];
  narrowing: BreakdownNarrowing;
  empty: DataTableState | undefined;
}>) {
  const [sort, setSort] = useState<CategorySort | null>(null);
  const [open, setOpen] = useUrlState('attribute', stringListUrlCodec, { history: 'replace' });
  const shown = filterCategories(categories, narrowing);
  const rows = sort ? sortCategories(shown, sort) : shown;
  const sortable = (key: CategorySort['key']) => ({
    active: sort?.key === key,
    descending: sort?.key === key ? sort.descending : key !== 'attribute',
    onSort: () =>
      setSort({
        key,
        descending: sort?.key === key ? !sort.descending : key !== 'attribute',
      }),
  });
  const columns: readonly DataTableColumn[] = [
    { key: 'attribute', kind: 'identity', label: 'Attribute', sort: sortable('attribute') },
    { key: 'negative', label: 'Negative', kind: 'number', sort: sortable('negative') },
    { key: 'positive', label: 'Positive', kind: 'number', sort: sortable('positive') },
    { key: 'share', label: 'Share negative', kind: 'number', width: 'metric' },
    {
      key: 'split',
      label: 'Negative vs positive',
      width: 'category',
      priority: 'low',
      sort: sortable('share'),
    },
  ];
  return (
    <DataTable label="Attributes" columns={columns} state={rows.length ? undefined : empty}>
      {rows.map((category) => (
        <CategoryRow
          key={category.category}
          category={category}
          open={open.includes(category.category)}
          onToggle={() => setOpen(toggledKeys(open, category.category))}
        />
      ))}
    </DataTable>
  );
}

function CategoryRow({
  category,
  open,
  onToggle,
}: Readonly<{ category: Category; open: boolean; onToggle: () => void }>) {
  const share = categoryShare(category);
  const quotes = category.attributes.flatMap((attribute) =>
    attribute.quotes.map((quote) => ({ attribute: attribute.attribute, quote })),
  );
  return (
    <Fragment>
      <TableRow>
        <TableCell>
          {quotes.length ? (
            <ExpandToggle open={open} onToggle={onToggle}>
              {category.category}
            </ExpandToggle>
          ) : (
            <Text variant="value" box="indent">
              {category.category}
            </Text>
          )}
        </TableCell>
        <TableCell numeric>{formatCount(category.negative)}</TableCell>
        <TableCell numeric>{formatCount(category.positive)}</TableCell>
        <TableCell numeric>
          {share.kind === 'empty' ? (
            <Absence />
          ) : (
            <Inline as="span" inline>
              {share.small ? <Tag>{SMALL_SAMPLE}</Tag> : null}
              {share.text}
            </Inline>
          )}
        </TableCell>
        <TableCell>
          <PolaritySplit negative={category.negative} positive={category.positive} />
        </TableCell>
      </TableRow>
      {open && quotes.length ? <QuoteRows label={category.category} quotes={quotes} /> : null}
    </Fragment>
  );
}

const QUOTE_COLUMNS: readonly DataTableColumn[] = [
  { key: 'attribute', kind: 'identity', label: 'Attribute', width: 'name' },
  { key: 'quote', label: 'In the answer', width: 'reading' },
  { key: 'sentiment', label: 'Sentiment', width: 'status' },
  { key: 'engine', label: 'Engine', width: 'category' },
  { key: 'prompt', label: 'Prompt', priority: 'low' },
];

function QuoteRows({
  label,
  quotes,
}: Readonly<{ label: string; quotes: readonly { attribute: string; quote: PerceptionQuote }[] }>) {
  const span = useShownSpan(['attribute', 'negative', 'positive', 'share', 'split']);
  return (
    <TableRow>
      <TableCell nested colSpan={span}>
        <DataTable label={`${label} quotes`} columns={QUOTE_COLUMNS}>
          {quotes.map(({ attribute, quote }) => (
            <TableRow key={`${quote.execution_id}:${quote.text}`}>
              <TableCell wrap="normal" alignTop>
                {attribute}
              </TableCell>
              <TableCell wrap="normal" alignTop>
                <AnswerLink answer={quote} attributes>
                  “{quote.text}”
                </AnswerLink>
              </TableCell>
              <TableCell alignTop>
                <StatusMark variant="sentiment" value={quote.polarity}>
                  {quote.polarity === 'negative' ? 'Negative' : 'Positive'}
                </StatusMark>
              </TableCell>
              <TableCell alignTop>
                <EngineCell engine={quote.logical_engine} />
              </TableCell>
              <TableCell wrap="normal" alignTop>
                <AnswerLink answer={quote} attributes text="inherit" underline="hover">
                  {quote.prompt}
                </AnswerLink>
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      </TableCell>
    </TableRow>
  );
}
