import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { useQuery } from '@tanstack/react-query';

import { ReportPage } from '@/components/templates/report-page';
import { Button } from '@/components/ui/button';
import { ProjectLink } from '@/components/ui/project-link';
import { ClampText } from '@/components/ui/clamp-text';
import { DataTable } from '@/components/ui/data-table';
import { TableCell, TableRow } from '@/components/ui/table';
import { Absence } from '@/components/ui/absence';
import { Value } from '@/components/ui/value';
import { FigureStrip } from '@/components/ui/figure-strip';
import { MeterRow } from '@/components/ui/meter';
import { Stack } from '@/components/ui/layout';
import { TitledSection } from '@/components/ui/section';
import { StateBlock } from '@/components/ui/state-block';
import { readErrorProps } from '@/components/ui/notice';
import { windowFilter } from '@/components/products/product-scope-filters';
import type {
  CommerceMarketplaces,
  CommerceShoppingOverview,
} from '@citeladder/contracts/commerce-suite';
import { commerceQueries } from '@/lib/api/commerce';
import { formatCount, formatPercent } from '@/lib/format';
import { ShoppingBag } from '@/lib/icons';
import { overviewSearch, useProductWindow } from '@/lib/products/product-filters';
import { useProjectScope } from '@/lib/project/active-project-scope';

type Prompt = CommerceMarketplaces['prompts'][number];

function RankCell({ prompt, domain }: Readonly<{ prompt: Prompt; domain: string }>) {
  const cell = prompt.ranks.find((rank) => rank.domain === domain);
  if (!cell) return <Absence label="Not named" />;
  return <Value value={cell.rank === null ? 'Unranked' : formatCount(cell.rank)} />;
}

function RankTable({ data }: Readonly<{ data: CommerceMarketplaces }>) {
  return (
    <DataTable
      paging={{ noun: 'queries' }}
      title="Rank by query"
      description={
        data.merchants.length
          ? 'Best rank of your products in AI answers · — means not named'
          : 'No tracked retailer named'
      }
      columns={[
        { key: 'query', label: 'Query', kind: 'identity' },
        { key: 'topic', label: 'Topic', kind: 'text', width: 'name' },
        ...data.merchants.map(({ domain }) => ({
          key: domain,
          label: domain.replace(/^www\./u, ''),
          kind: 'number' as const,
        })),
        { key: 'leader', label: 'Top slot held by', kind: 'text', width: 'name' },
      ]}
    >
      {data.prompts.map((prompt) => (
        <TableRow key={prompt.prompt_id ?? prompt.text}>
          <TableCell>
            <ClampText>{prompt.text}</ClampText>
          </TableCell>
          <TableCell>
            {prompt.topic ? <ClampText>{prompt.topic}</ClampText> : <Absence state="not_set" />}
          </TableCell>
          {data.merchants.map(({ domain }) => (
            <TableCell key={domain}>
              <RankCell prompt={prompt} domain={domain} />
            </TableCell>
          ))}
          <TableCell>
            {prompt.leader ? (
              <ClampText>{prompt.leader.brand}</ClampText>
            ) : (
              <Absence state="none" />
            )}
          </TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

function ShelfShare({ overview }: Readonly<{ overview: CommerceShoppingOverview }>) {
  const brands = overview.brands
    .flatMap((brand) =>
      brand.share_of_shelf === null ? [] : [{ ...brand, share: brand.share_of_shelf }],
    )
    .sort((a, b) => b.share - a.share);
  return (
    <TitledSection
      title="Share of shelf by brand"
      description={`Product slots in AI answers, last ${overview.window_days} days`}
    >
      {brands.length ? (
        <Stack gap="item">
          {brands.map((brand) => (
            <MeterRow
              key={brand.brand}
              name={brand.brand}
              figure={formatPercent(brand.share)}
              value={brand.share * 100}
              label={`${brand.brand} share of shelf`}
              tone={brand.owned ? 'accent' : 'neutral'}
              wide
            />
          ))}
        </Stack>
      ) : (
        <StateBlock kind="empty" icon={ShoppingBag} heading="No brand held a slot yet" />
      )}
    </TitledSection>
  );
}

function Figures({
  data,
  overview,
}: Readonly<{ data: CommerceMarketplaces; overview: CommerceShoppingOverview }>) {
  const owned = overview.brands.filter((brand) => brand.owned && brand.share_of_shelf !== null);
  const share = owned.length
    ? owned.reduce((sum, brand) => sum + (brand.share_of_shelf ?? 0), 0)
    : null;
  const unlisted = data.merchants.filter((merchant) => !merchant.named).length;
  return (
    <FigureStrip
      segments={[
        {
          key: 'queries',
          label: 'Queries tracked',
          value: formatCount(data.prompt_total),
          sub: `Shopping prompts, last ${data.window_days} days`,
        },
        {
          key: 'top',
          label: `In top ${data.top_rank}`,
          value: data.merchants.length ? (
            `${formatCount(data.prompts_in_top)} of ${formatCount(data.prompt_total)}`
          ) : (
            <Absence state="none" label="No retailer named" />
          ),
          sub: 'On at least one merchant',
        },
        {
          key: 'share',
          label: 'Share of shelf',
          value: share === null ? <Absence state="unavailable" /> : formatPercent(share),
          sub: 'Product slots held, all merchants',
        },
        {
          key: 'unlisted',
          label: 'Not listed',
          value: data.merchants.length ? (
            `${formatCount(unlisted)} of ${formatCount(data.merchants.length)}`
          ) : (
            <Absence state="none" label="No retailer named" />
          ),
          sub: 'Merchants with none of your products named',
        },
      ]}
    />
  );
}

export function MarketplacesScreen() {
  const { workspaceId, projectId } = useProjectScope();
  const scope = { workspaceId, projectId };
  const [windowDays, setWindow] = useProductWindow();
  const search = overviewSearch({ window: windowDays, category: null });
  const marketplaces = useQuery(commerceQueries.marketplaces(scope, search));
  const overview = useQuery(commerceQueries.overview(scope, search));
  const days = Number(windowDays);
  const body = () => {
    const data = marketplaces.data;
    const shelf = overview.data;
    const failed = marketplaces.isError ? marketplaces : overview;
    const stale = <StaleNotice read={failed} subject="marketplaces" />;
    const readable = !isUnread(marketplaces) && !isUnread(overview);
    if (readable && data?.window_days === days && shelf?.window_days === days) {
      if (data.executions === 0)
        return (
          <>
            {stale}
            <StateBlock
              kind="empty"
              icon={ShoppingBag}
              heading={`No shopping answers in the last ${data.window_days} days`}
              action={
                <Button asChild>
                  <ProjectLink href="/products">Open Products</ProjectLink>
                </Button>
              }
            />
          </>
        );
      return (
        <>
          {stale}
          <Figures data={data} overview={shelf} />
          <RankTable data={data} />
          <ShelfShare overview={shelf} />
        </>
      );
    }
    if (marketplaces.isPending || overview.isPending)
      return (
        <StateBlock
          kind="loading"
          label="Loading marketplaces"
          shape={{ kind: 'figures', count: 4 }}
        />
      );
    return (
      <StateBlock
        kind="error"
        {...readErrorProps(failed)}
        title="Couldn't load marketplaces"
        fallback="Marketplaces could not be loaded."
      />
    );
  };
  return (
    <ReportPage filters={{ filters: [windowFilter(windowDays, setWindow)] }}>{body()}</ReportPage>
  );
}
