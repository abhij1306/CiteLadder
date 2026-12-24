import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { Fragment, useId, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';

import { HierarchyCard } from '@/components/site-health/architecture-hierarchy';
import { OrphanPageDrawer, orphanSegment } from '@/components/site-health/architecture-orphans';
import { PageKindBadge } from '@/components/site-health/page-kind-badge';
import { StatusMark } from '@/components/ui/status-mark';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { useShownSpan } from '@/components/ui/data-table-fit';
import { Icon } from '@/components/ui/icon';
import { Inline, Stack } from '@/components/ui/layout';
import { Pressable } from '@/components/ui/pressable';
import { PageLink } from '@/components/site-health/page-link';
import { Absence } from '@/components/ui/absence';
import { TableCell, TableRow, UrlText } from '@/components/ui/table';
import { ChevronDown, ChevronRight, ListTree } from '@/lib/icons';
import { siteHealthQueries } from '@/lib/api/site-health-queries';
import type {
  ArchitectureNode,
  ArchitecturePageKind,
  CoverageState,
  SiteArchitecture,
} from '@citeladder/contracts';
import { formatCount, formatPercent } from '@/lib/format';
import { readErrorProps } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';
import { Section, SectionHeader, SectionStack, SectionTitle } from '@/components/ui/section';
import { FigureStrip } from '@/components/ui/figure-strip';
import { Text } from '@/components/ui/typography';
import { QuietLink } from '@/components/ui/actions';
import { useOpenRows } from '@/lib/use-open-rows';

const COVERAGE_LABELS: Record<CoverageState, string> = {
  complete: 'Complete coverage',
  partial: 'Partial coverage',
  unknown: 'Coverage unknown',
};

const COVERAGE_REASON_LABELS: Record<string, string> = {
  discovery_bounded_or_stopped: 'discovery was bounded or stopped early',
  no_observed_urls: 'no URLs were observed',
  discovery_not_completed: 'discovery did not finish',
  url_map_failed: 'the site map request failed, so only the homepage was crawled',
  url_map_partial: 'the site map returned only part of the site',
  url_map_exhausted: 'the crawl audits every page the site map lists',
  sitemap_limit_reached: 'the sitemap listed more than the crawl could read',
  sitemap_documents_unread: 'a sitemap file could not be read',
  tracked_pages_below_site: 'the site lists more pages than the crawl tracks',
  sitemap_exhausted: 'the crawl read the whole sitemap and every page it lists',
};

export function ArchitecturePanel({
  workspaceId,
  projectId,
  crawlId,
}: Readonly<{ workspaceId: string; projectId: string; crawlId?: string }>) {
  const architecture = useQuery(
    siteHealthQueries.architecture({ workspaceId, projectId }, crawlId),
  );

  if (architecture.isLoading) {
    return (
      <StateBlock
        kind="loading"
        label="Loading the observed architecture"
        shape={{ kind: 'figures', count: 3 }}
      />
    );
  }
  if (isUnread(architecture))
    return (
      <StateBlock
        kind="error"
        {...readErrorProps(architecture)}
        fallback="Couldn't load the site architecture."
        title="Couldn't load the site architecture"
      />
    );
  if (!architecture.data || architecture.data.state === 'unavailable') {
    return (
      <StateBlock
        kind="empty"
        heading="Site architecture isn't available yet"
        description={architecture.data?.limitations[0]}
      />
    );
  }
  return (
    <>
      <StaleNotice read={architecture} subject="the site architecture" />
      <ArchitectureLedger data={architecture.data} />
    </>
  );
}

function pagesByKind(nodes: ArchitectureNode[]): Map<string, ArchitectureNode[]> {
  const grouped = new Map<string, ArchitectureNode[]>();
  for (const node of nodes) {
    const pages = grouped.get(node.page_kind);
    if (pages) pages.push(node);
    else grouped.set(node.page_kind, [node]);
  }
  for (const pages of grouped.values()) {
    pages.sort((left, right) => left.url.localeCompare(right.url));
  }
  return grouped;
}

function ArchitectureLedger({ data }: Readonly<{ data: SiteArchitecture }>) {
  const grouped = useMemo(() => pagesByKind(data.nodes), [data.nodes]);
  const pageKinds = useMemo(
    () => [...data.page_kinds].sort((left, right) => right.page_count - left.page_count),
    [data.page_kinds],
  );

  return (
    <SectionStack data-testid="site-architecture">
      <ArchitectureEvidence data={data} />
      <PageKindTable
        pageKinds={pageKinds}
        grouped={grouped}
        crawlId={data.crawl_id}
        coverage={data.coverage_state}
        reasons={data.coverage_reasons}
      />
      <HierarchyCard nodes={data.nodes} crawlId={data.crawl_id} />
    </SectionStack>
  );
}

function pageKindDescription(coverage: CoverageState, reasons: readonly string[]): string | null {
  const named = reasons.filter((reason) => reason in COVERAGE_REASON_LABELS);
  if (coverage === 'complete' || named.length === 0) return null;
  const why = named.map((reason) => COVERAGE_REASON_LABELS[reason]).join('; ');
  return `Limited: ${why}`;
}

function PageKindTable({
  pageKinds,
  grouped,
  crawlId,
  coverage,
  reasons,
}: Readonly<{
  pageKinds: ArchitecturePageKind[];
  grouped: Map<string, ArchitectureNode[]>;
  crawlId: string | null;
  coverage: CoverageState;
  reasons: readonly string[];
}>) {
  const { isOpen, toggle } = useOpenRows();
  const pagesId = useId();
  const why = pageKindDescription(coverage, reasons);
  return (
    <DataTable
      title="Page kinds"
      description={why || undefined}
      actions={
        <StatusMark tone={coverage === 'complete' ? 'positive' : 'warning'}>
          {COVERAGE_LABELS[coverage]}
        </StatusMark>
      }
      columns={PAGE_KIND_COLUMNS}
      state={
        pageKinds.length === 0
          ? {
              kind: 'empty',
              icon: ListTree,
              headingLevel: 3,
              heading: 'No page kinds were measured',
            }
          : undefined
      }
    >
      {pageKinds.map((pageKind) => {
        const open = isOpen(pageKind.page_kind);
        const pages = grouped.get(pageKind.page_kind) ?? [];
        const listId = `${pagesId}-${pageKind.page_kind}`;
        return (
          <Fragment key={pageKind.page_kind}>
            <TableRow>
              <TableCell>
                <Pressable
                  type="button"
                  aria-expanded={open}
                  aria-controls={listId}
                  onClick={() => toggle(pageKind.page_kind)}
                  box="auto"
                >
                  <Inline as="span">
                    <Icon icon={open ? ChevronDown : ChevronRight} tone="ink-2" />
                    <PageKindBadge pageKind={pageKind.page_kind} />
                  </Inline>
                </Pressable>
              </TableCell>
              <TableCell numeric>{pageKind.page_count}</TableCell>
              <TableCell numeric>
                <IndexableCount pageKind={pageKind} />
              </TableCell>
              <TableCell numeric>
                {pageKind.orphan_count ?? <Absence state="not_measured" />}
              </TableCell>
            </TableRow>
            {open ? <PageKindPages id={listId} pages={pages} crawlId={crawlId} /> : null}
          </Fragment>
        );
      })}
    </DataTable>
  );
}

function IndexableCount({ pageKind }: Readonly<{ pageKind: ArchitecturePageKind }>) {
  const { indexable_count: indexable, indexable_checked_count: checked } = pageKind;
  if (indexable === null || checked === 0) return <Absence state="not_measured" />;
  return `${formatCount(indexable)} / ${formatCount(checked)}${checked < pageKind.page_count ? ' checked' : ''}`;
}

const PAGE_KIND_COLUMNS: readonly DataTableColumn[] = [
  { key: 'kind', label: 'Page kind', kind: 'identity' },
  { key: 'pages', label: 'Pages crawled', kind: 'number' },
  { key: 'indexable', label: 'Indexable', kind: 'number' },
  { key: 'orphaned', label: 'Orphaned', kind: 'number', priority: 'low' },
];
const PAGE_KIND_KEYS = PAGE_KIND_COLUMNS.map((column) => column.key);

function PageKindPages({
  id,
  pages,
  crawlId,
}: Readonly<{ id: string; pages: ArchitectureNode[]; crawlId: string | null }>) {
  const span = useShownSpan(PAGE_KIND_KEYS);
  return (
    <TableRow id={id} well>
      <TableCell colSpan={span}>
        {pages.length === 0 ? (
          <StateBlock kind="empty" inline message="No pages of this kind to list." />
        ) : (
          <Stack as="ul" gap="item" box="scroll">
            {pages.map((page) => (
              <li key={page.site_url_id} className="min-w-0">
                {crawlId ? (
                  <PageLink text="body" box="block" crawlId={crawlId} siteUrlId={page.site_url_id}>
                    <UrlText url={page.url} />
                  </PageLink>
                ) : (
                  <Text variant="body" box="row">
                    <UrlText url={page.url} />
                  </Text>
                )}
              </li>
            ))}
          </Stack>
        )}
      </TableCell>
    </TableRow>
  );
}

function ArchitectureEvidence({ data }: Readonly<{ data: SiteArchitecture }>) {
  const linking = data.internal_linking;
  const [orphansOpen, setOrphansOpen] = useState(false);
  const linkedShare = linking.pages_with_incoming_percentage;
  return (
    <Section>
      <SectionHeader
        actions={
          <QuietLink href="/site?tab=internal-links">Review internal link suggestions</QuietLink>
        }
      >
        <SectionTitle>Internal linking</SectionTitle>
      </SectionHeader>
      <FigureStrip
        segments={[
          {
            key: 'content-links',
            label: 'In-content links',
            value: formatCount(linking.content_link_count),
            sub: `${formatCount(linking.internal_link_count)} including menus`,
          },
          {
            key: 'incoming',
            label: 'Have incoming links',
            value: linkedShare === null ? null : formatPercent(linkedShare),
            sub: `${formatCount(linking.pages_with_incoming_count)} pages crawled`,
          },
          orphanSegment({
            pages: linking.orphan_pages,
            total: linking.orphan_page_count,
            onOpen: () => setOrphansOpen(true),
          }),
        ]}
      />
      <OrphanPageDrawer
        pages={linking.orphan_pages}
        total={linking.orphan_page_count}
        crawlId={data.crawl_id}
        open={orphansOpen}
        onOpenChange={setOrphansOpen}
      />
    </Section>
  );
}
