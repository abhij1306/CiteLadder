import { AreaChart } from '@/components/ui/area-chart';
import { BarList } from '@/components/ui/bar-list';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { RankWhiskers } from '@/components/ui/rank-whiskers';
import { SectionContent, TitledSection } from '@/components/ui/section';
import { StateBlock } from '@/components/ui/state-block';
import { TableCell, TableCellLines, TableRow } from '@/components/ui/table';
import { TextLink } from '@/components/ui/text-link';
import type { CommerceProductDetail } from '@citeladder/contracts/commerce-suite';
import { formatCount, formatPercent, formatShortDate } from '@/lib/format';
import { CountBars } from './count-bars';
import { productHref, type ProductScopeFilters } from '@/lib/products/product-filters';
import { ratingText } from '@/lib/products/product-columns';
import { wholePercentAxis } from '@/lib/visibility/dashboard';

type Detail = Readonly<{ detail: CommerceProductDetail }>;

const percentOf = (share: number | null) => (share === null ? null : share * 100);

export function ProductTrend({ detail }: Detail) {
  return (
    <TitledSection title="Visibility and win rate">
      <SectionContent>
        <AreaChart
          label="Visibility and win rate over time"
          name="Visibility"
          data={detail.trend.map((point) => ({
            label: `${formatShortDate(point.date)} · ${formatCount(point.appearances)} of ${formatCount(point.executions)} prompt runs`,
            axisLabel: formatShortDate(point.date),
            value: percentOf(point.visibility),
            timestamp: Date.parse(point.date),
          }))}
          series={[
            { label: 'Win rate', values: detail.trend.map((point) => percentOf(point.win_rate)) },
          ]}
          yMax={100}
          yFormat={wholePercentAxis}
          lonePoint="plot"
          you
        />
      </SectionContent>
    </TitledSection>
  );
}

export function CoFeaturedProducts({
  detail,
  scope,
}: Detail & Readonly<{ scope: ProductScopeFilters }>) {
  const total = detail.answer_total;
  return (
    <TitledSection title="Competing products">
      <SectionContent>
        {detail.competing.length ? (
          <BarList
            label="Competing products"
            heads={['Product', 'Rating', 'Named together']}
            rows={detail.competing.map((row) => ({
              key: row.holder_id,
              label: (
                <TextLink href={productHref(row.holder_id, scope)} text="inherit" underline="hover">
                  {row.name}
                </TextLink>
              ),
              value: row.shared,
              detail: ratingText(row.rating),
              figure: formatPercent(total > 0 ? row.shared / total : 0),
            }))}
          />
        ) : (
          <StateBlock kind="empty" inline message="No other product was named beside it." />
        )}
      </SectionContent>
    </TitledSection>
  );
}

export function PositionVsCompetitors({ detail }: Detail) {
  const holders = [
    { ...detail.product, ranks: detail.ranks, you: true },
    ...detail.competing.map((row) => ({ ...row, you: false })),
  ];
  const items = holders.flatMap(({ holder_id, name, ranks, you }) =>
    ranks
      ? [
          {
            key: holder_id,
            name,
            you,
            ...ranks,
          },
        ]
      : [],
  );
  return (
    <TitledSection title="Position vs competitors">
      <SectionContent>
        {items.length ? (
          <RankWhiskers items={items} label="Best, median and worst rank of each product" />
        ) : (
          <StateBlock
            kind="empty"
            inline
            message="No prompt run ranked it or its competing products."
          />
        )}
      </SectionContent>
    </TitledSection>
  );
}

const RANK_ROWS = [
  { key: 'first', label: '#1' },
  { key: 'second', label: '#2' },
  { key: 'third', label: '#3' },
  { key: 'lower', label: '#4 or lower' },
] as const;

export function RankSplit({ detail }: Detail) {
  const split = detail.rank_split;
  const ranked = RANK_ROWS.reduce((sum, row) => sum + split[row.key], 0);
  return (
    <TitledSection title="Rank held">
      <SectionContent>
        {ranked ? (
          <BarList
            label="Ranked prompt runs by the rank it held"
            heads={['Rank', 'Ranked prompt runs']}
            rows={RANK_ROWS.map((row) => ({
              key: row.key,
              label: row.label,
              value: split[row.key],
              figure: `${formatPercent(split[row.key] / ranked)} · ${formatCount(split[row.key])}`,
            }))}
          />
        ) : (
          <StateBlock kind="empty" inline message="No prompt run ranked it." />
        )}
      </SectionContent>
    </TitledSection>
  );
}

export function FanOutQueries({ detail }: Detail) {
  return (
    <CountBars
      title="Fan-out queries"
      heads={['Query', 'Prompt runs']}
      rows={detail.fan_out_queries.map((row) => ({ key: row.query, count: row.count }))}
      empty="No fan-out queries were captured in the prompt runs that named it."
    />
  );
}

export function Merchants({ detail }: Detail) {
  return (
    <CountBars
      title="Merchants"
      heads={['Merchant', 'Prompt runs']}
      rows={detail.merchants.map((row) => ({ key: row.name, count: row.count }))}
      empty="No prompt run named a merchant for it."
    />
  );
}

const SOURCE_COLUMNS: readonly DataTableColumn[] = [
  { key: 'page', label: 'Page', kind: 'url' },
  { key: 'domain', label: 'Domain', width: 'category', priority: 'low' },
  { key: 'runs', label: 'Prompt runs', kind: 'number' },
];

export function Sources({ detail }: Detail) {
  return (
    <DataTable
      paging={{ noun: 'sources' }}
      title="Sources"
      columns={SOURCE_COLUMNS}
      state={
        detail.sources.length
          ? undefined
          : {
              kind: 'empty',
              inline: true,
              message: 'The prompt runs that named it cited no pages.',
            }
      }
    >
      {detail.sources.map((row) => (
        <TableRow key={row.url}>
          <TableCell>
            <TableCellLines
              primary={
                <TextLink variant="external" href={row.url} text="inherit">
                  {row.title || row.url}
                </TextLink>
              }
            />
          </TableCell>
          <TableCell>{row.domain}</TableCell>
          <TableCell numeric>{formatCount(row.count)}</TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}
