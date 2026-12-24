import { AppGrid } from '@/components/ui/app-grid';
import { BrandMark } from '@/components/ui/brand-mark';
import { FigureStrip } from '@/components/ui/figure-strip';
import { Inline, Stack } from '@/components/ui/layout';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { BusyRung } from '@/components/ui/rung-meter';
import { Section, SectionHeader, SectionStack, SectionTitle } from '@/components/ui/section';
import { ShapeSkeleton } from '@/components/ui/skeleton-block';
import { UrlText } from '@/components/ui/table';
import { TextLink } from '@/components/ui/text-link';
import { UsageCard } from '@/components/visibility/source-charts';
import { SourcePrompts } from '@/components/visibility/source-prompts';
import type { SourceFilters } from '@/components/visibility/source-rows';
import { BrandsCard, EnginesCard } from '@/components/visibility/source-url-cards';
import { SourceUrlPageCard } from '@/components/visibility/source-url-page';
import { siteLogo } from '@/lib/brand/site-logo';
import { useActiveProject } from '@/lib/project/project-scope';
import { count, hostOf, pathOf, ratio, sinceLabel } from '@/lib/visibility/sources';
import {
  useSourceSeries,
  useSourceUrl,
  type SourceQueries,
} from '@/lib/visibility/use-source-analysis';

export function SourceUrlDetail({
  url,
  filters,
  queries,
}: Readonly<{ url: string; filters: SourceFilters; queries: SourceQueries }>) {
  const query = useSourceUrl(queries, url);
  const usage = useSourceSeries(filters, queries, {
    dimension: 'url',
    domain: null,
    sourceType: null,
    url,
  });
  const data = query.data;
  const pending = query.isPending;
  const title = data?.title?.trim() || pathOf(url);

  return (
    <SectionStack>
      <Section aria-busy={query.isFetching} tray>
        <BusyRung active={query.isFetching} label="Updating source" />
        <PageIdentity title={title} url={url} />
        {query.isError ? (
          <Notice
            kind="read"
            {...readErrorProps(query)}
            title="Couldn't load this source"
            fallback="The request failed or timed out."
          />
        ) : null}
        {pending ? <ShapeSkeleton label="Loading" shape={{ kind: 'facts' }} /> : null}
        {data ? <Overview data={data} /> : null}
      </Section>

      <UsageCard dimension="url" query={usage} heading="Retrievals over time" />

      <AppGrid layout="halves">
        <EnginesCard engines={data?.engines} loading={pending} errored={query.isError} />
        <BrandsCard brands={data?.brands} loading={pending} errored={query.isError} />
      </AppGrid>

      <SourceUrlPageCard url={url} page={data?.page} loading={pending} />

      <SourcePrompts filters={filters} queries={queries} url={url} />
    </SectionStack>
  );
}

function PageIdentity({ title, url }: Readonly<{ title: string; url: string }>) {
  const host = hostOf(url);
  const project = useActiveProject();
  return (
    <SectionHeader>
      <Inline gap="compact" align="start">
        <BrandMark
          name={host ?? url}
          logoUrl={siteLogo(project, host)}
          websiteUrl={host ? `https://${host}` : null}
          placement="header"
          entity="site"
        />
        <Stack gap="tight" box="shrink">
          <SectionTitle truncate>{title}</SectionTitle>
          <TextLink variant="external" text="caption" href={url} box="row">
            <UrlText url={url} />
          </TextLink>
        </Stack>
      </Inline>
    </SectionHeader>
  );
}

function Overview({
  data,
}: Readonly<{ data: NonNullable<ReturnType<typeof useSourceUrl>['data']> }>) {
  return (
    <FigureStrip
      segments={[
        { key: 'retrievals', label: 'Retrievals', value: count(data.retrievals) },
        { key: 'citations', label: 'Citations', value: count(data.citations) },
        { key: 'citation-rate', label: 'Citation rate', value: ratio(data.citation_rate) },
        { key: 'prompts', label: 'Prompts using it', value: count(data.prompts) },
        { key: 'first-seen', label: 'First seen', value: sinceLabel(data.first_seen) },
        { key: 'last-seen', label: 'Last seen', value: sinceLabel(data.last_seen) },
      ]}
    />
  );
}
