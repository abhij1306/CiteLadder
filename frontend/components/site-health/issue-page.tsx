import { askAgentPrompt, buildFixPrompt } from '@/lib/site-health/issue-prompts';
import { AskAgentLink } from '@/components/agent/ask-agent-link';
import { useLocation } from 'react-router-dom';
import { IssueEvidence } from '@/components/site-health/issue-evidence';
import { IssueFixActions, type IssueFixScope } from '@/components/site-health/issue-fix-actions';
import { IssueValueLine, showsPageText, valueRange } from '@/components/site-health/issue-value';
import { AffectedPageLink, SharedOccurrences } from '@/components/site-health/shared-occurrences';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { IssueUrlTable } from '@/components/site-health/issue-urls';
import { Absence } from '@/components/ui/absence';
import {
  Section,
  SectionBleed,
  SectionFooter,
  SectionHeader,
  SectionTitle,
  SectionStack,
  TitledSection,
} from '@/components/ui/section';
import { siteHealthQueries } from '@/lib/api/site-health-queries';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { PageDrawerHost } from '@/components/site-health/page-drawer';
import { ReportPage } from '@/components/templates/report-page';
import { IssueSeverityMark } from '@/components/site-health/issue-severity-mark';
import { formatCount, formatPercent } from '@/lib/format';
import { Inline, Stack } from '@/components/ui/layout';
import { Pager } from '@/components/ui/pager';
import { TABLE_DEFAULT_PAGE_SIZE } from '@/lib/config/tables';
import { cursorControls, pageRange, type useCursorTable } from '@/lib/table/use-cursor-table';
import { Text } from '@/components/ui/typography';
import { useAgentPanelSeed } from '@/lib/agent/panel-context';
import type {
  AffectedPage,
  IssueFixProgress,
  SiteIssue,
  SiteIssueDetail,
} from '@citeladder/contracts';
import { originOf, sitePath } from '@/lib/site-health/evidence-values';
import {
  isSiteLevelRule,
  linkOutcomeLabel,
  pageCountLabel,
  siteLevelEvidence,
  type SiteLevelEvidence,
} from '@/lib/site-health/site-level-evidence';
import { issueTitle } from '@/lib/site-health/issues';
import {
  groupOccurrences,
  loadedPageCount,
  type OccurrenceEntry,
} from '@/lib/site-health/occurrence-groups';
import { FigureStrip } from '@/components/ui/figure-strip';
import { ClampText } from '@/components/ui/clamp-text';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';
import { FactList } from '@/components/ui/facts';

export type IssueHead = Pick<
  SiteIssue,
  | 'group_id'
  | 'rule_id'
  | 'title'
  | 'dimension'
  | 'severity'
  | 'description'
  | 'remediation'
  | 'affected_url_count'
> &
  Partial<Pick<SiteIssue, 'page_kinds'>>;

function IssueBrief({ issue }: Readonly<{ issue: IssueHead }>) {
  const facts = [
    issue.description ? { label: 'Check', value: issue.description } : null,
    issue.remediation ? { label: 'Fix', value: issue.remediation } : null,
  ].filter((fact) => fact !== null);
  if (!facts.length) return null;
  return <FactList layout="prose" facts={facts} />;
}

export function IssuePage({
  issue,
  scope,
  crawlId,
  pageKind,
  detailQuery,
  occurrences,
  onClose,
}: Readonly<{
  issue: IssueHead;
  scope: IssueFixScope;
  crawlId: string;
  pageKind?: string;
  detailQuery: UseQueryResult<SiteIssueDetail>;
  occurrences: ReturnType<typeof useCursorTable>;
  onClose: () => void;
}>) {
  const loaded = detailQuery.isError ? undefined : detailQuery.data;
  const detail = loaded?.group_id === issue.group_id ? loaded : undefined;
  const handoff = {
    issueGroup: { crawlId, groupId: issue.group_id },
    prompt: askAgentPrompt(issue),
    skillId: 'technical_health',
  };
  useAgentPanelSeed(handoff);
  const pageLevel = !isSiteLevelRule(issue.rule_id);
  const title = issueTitle(issue);
  const crawl = useQuery(siteHealthQueries.crawl(scope.workspaceId, crawlId));
  const audited = crawl.data?.score_summary?.analyzed_count ?? null;
  const fixes = useQuery(siteHealthQueries.issueFixes(scope.workspaceId, crawlId));
  const progress = fixes.data?.items.find((item) => item.group_id === issue.group_id);
  const location = useLocation();
  const back = new URLSearchParams(location.search);
  back.delete('issue');
  const backQuery = back.toString();
  const backHref = backQuery ? `${location.pathname}?${backQuery}` : location.pathname;
  return (
    <PageDrawerHost workspaceId={scope.workspaceId}>
      <ReportPage
        trail={[
          {
            label: 'Issues',
            href: backHref,
            onClick: (event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey) return;
              event.preventDefault();
              onClose();
            },
          },
        ]}
        crumb={{ label: title }}
        actions={
          <Inline wrap justify="end">
            <IssueFixActions
              scope={scope}
              crawlId={crawlId}
              groupId={issue.group_id}
              pageLevel={pageLevel}
            />
            <CopyButton value={buildFixPrompt(issue)} variant="secondary" box="fit">
              Copy fix prompt
            </CopyButton>
          </Inline>
        }
      >
        <SectionStack label={title}>
          <TitledSection title={title} actions={<IssueSeverityMark issue={issue} />}>
            <IssueBrief issue={issue} />
            <IssueFigures
              issue={issue}
              audited={audited}
              progress={progress}
              loading={fixes.isPending}
            />
          </TitledSection>
          {pageLevel ? (
            <IssueUrlTable
              workspaceId={scope.workspaceId}
              crawlId={crawlId}
              groupId={issue.group_id}
              ruleId={issue.rule_id}
              initialPageKind={pageKind}
            />
          ) : (
            <Section aria-busy={detailQuery.isFetching || undefined}>
              <SectionHeader>
                <SectionTitle level={3}>Affected pages</SectionTitle>
              </SectionHeader>
              <OccurrenceList
                issue={issue}
                detail={detail}
                crawlId={crawlId}
                query={detailQuery}
                firstPage={!occurrences.canPrev}
              />
              {occurrences.canPrev ||
              detail?.next_cursor ||
              occurrences.pageSize > TABLE_DEFAULT_PAGE_SIZE ? (
                <SectionFooter>
                  <Pager
                    range={{
                      ...pageRange(
                        occurrences.page,
                        occurrences.pageSize,
                        detail?.occurrences.length ?? 0,
                      ),
                      total: detail?.occurrence_count ?? 0,
                      noun: 'occurrences',
                    }}
                    pageSize={{ value: occurrences.pageSize, onChange: occurrences.setPageSize }}
                    {...cursorControls(occurrences, detail?.next_cursor)}
                    busy={detailQuery.isFetching}
                  />
                </SectionFooter>
              ) : null}
            </Section>
          )}
        </SectionStack>
      </ReportPage>
    </PageDrawerHost>
  );
}

type FigureFacts = Pick<IssueHead, 'affected_url_count'> &
  Partial<Pick<SiteIssue, 'new_url_count' | 'resolved_url_count'>>;

const PENDING_FIX_FIGURES = ['Marked fixed', 'Awaiting re-audit'].map((label) => ({
  label,
  value: null,
  loading: true,
}));

function IssueFigures({
  issue,
  audited,
  progress,
  loading,
}: Readonly<{
  issue: FigureFacts;
  audited: number | null;
  progress:
    | Pick<IssueFixProgress, 'fixed_url_count' | 'verified_url_count' | 'rerun_url_count'>
    | undefined;
  loading: boolean;
}>) {
  const count = (value: number | null | undefined) =>
    value === null || value === undefined ? <Absence state="not_measured" /> : formatCount(value);
  const figures = [
    { label: 'Affected pages', value: formatCount(issue.affected_url_count) },
    {
      label: 'Share of audited pages',
      value: audited ? formatPercent(issue.affected_url_count / audited) : count(null),
    },
    { label: 'New since last crawl', value: count(issue.new_url_count) },
    { label: 'Fixed since last crawl', value: count(issue.resolved_url_count) },
    ...(loading ? PENDING_FIX_FIGURES : []),
    ...(progress
      ? [
          { label: 'Marked fixed', value: formatCount(progress.fixed_url_count) },
          ...(progress.rerun_url_count === null
            ? []
            : [
                {
                  label: 'Awaiting re-audit',
                  value: formatCount(progress.fixed_url_count - progress.verified_url_count),
                },
              ]),
        ]
      : []),
  ];
  return (
    <FigureStrip
      label="Issue figures"
      segments={figures.map((figure) => ({ key: figure.label, ...figure }))}
    />
  );
}

export function PendingIssuePage({
  detailQuery,
  onClose,
}: Readonly<{ detailQuery: UseQueryResult<SiteIssueDetail>; onClose: () => void }>) {
  return (
    <ReportPage
      actions={
        <Button variant="quiet" onClick={onClose}>
          Back to issues
        </Button>
      }
    >
      <SectionStack label="Issue">
        {detailQuery.isError ? (
          <Notice
            kind="read"
            {...readErrorProps(detailQuery)}
            fallback="Couldn't load this issue."
            title="Couldn't load this issue"
          />
        ) : (
          <StateBlock kind="loading" label="Loading the issue…" shape={{ kind: 'list' }} />
        )}
      </SectionStack>
    </ReportPage>
  );
}

function OccurrenceList({
  issue,
  detail,
  crawlId,
  query,
  firstPage,
}: Readonly<{
  issue: IssueHead;
  detail: SiteIssueDetail | undefined;
  crawlId: string;
  query: UseQueryResult<SiteIssueDetail>;
  firstPage: boolean;
}>) {
  if (query.isError)
    return (
      <Notice
        kind="read"
        {...readErrorProps(query)}
        fallback="Couldn't load affected URLs."
        title="Couldn't load affected URLs"
      />
    );
  if (query.isPending || !detail) {
    return (
      <StateBlock kind="loading" label="Loading affected pages" shape={{ kind: 'list', rows: 3 }} />
    );
  }
  if (detail.occurrences.length === 0)
    return <StateBlock kind="empty" inline message="No affected URLs found." />;
  const first = detail.occurrences[0];
  const siteLevel = first ? siteLevelEvidence(issue.rule_id, first.evidence) : null;
  if (siteLevel) return <SiteLevelList evidence={siteLevel} crawlId={crawlId} />;
  const complete = firstPage && !detail.next_cursor;
  const loaded = loadedPageCount(detail.occurrences);
  const entries: OccurrenceEntry<AffectedPage>[] = detail.occurrences.some((row) =>
    showsPageText(row.value),
  )
    ? detail.occurrences.map((occurrence): OccurrenceEntry<AffectedPage> => ({
        kind: 'page',
        occurrence,
      }))
    : groupOccurrences(detail.occurrences);
  return (
    <SectionBleed as="ul" rows>
      {entries.map((entry) =>
        entry.kind === 'page' ? (
          <PageOccurrence
            key={entry.occurrence.occurrence_id}
            issue={issue}
            occurrence={entry.occurrence}
            crawlId={crawlId}
          />
        ) : (
          <SharedOccurrences
            key={entry.key}
            issue={issue}
            entry={entry}
            crawlId={crawlId}
            scope={{
              pageCount: entry.pageCount,
              loadedPageCount: loaded,
              totalPageCount: detail.affected_url_count,
              complete,
            }}
          />
        ),
      )}
    </SectionBleed>
  );
}

function PageOccurrence({
  issue,
  occurrence,
  crawlId,
}: Readonly<{
  issue: IssueHead;
  occurrence: AffectedPage;
  crawlId: string;
}>) {
  const range = valueRange(occurrence.rule_id, occurrence.evidence, occurrence.value);
  return (
    <Stack as="li" gap="tight">
      <AffectedPageLink
        crawlId={crawlId}
        siteUrlId={occurrence.site_url_id}
        title={occurrence.title}
        url={occurrence.display_url}
        pageKind={occurrence.page_kind}
      />
      <IssueValueLine value={occurrence.value} hint={range?.hint} />
      {range ? null : <IssueEvidence occurrence={occurrence} />}
      <AskAgentLink
        appearance="text"
        handoff={{
          issueGroup: { crawlId, groupId: issue.group_id, siteUrlId: occurrence.site_url_id },
          prompt: askAgentPrompt(issue, occurrence.display_url),
          skillId: 'technical_health',
        }}
      >
        Ask agent about this page
      </AskAgentLink>
    </Stack>
  );
}

function SiteLevelList({
  evidence,
  crawlId,
}: Readonly<{ evidence: SiteLevelEvidence; crawlId: string }>) {
  if (evidence.kind === 'duplicate_sets')
    return <DuplicateSetList evidence={evidence} crawlId={crawlId} />;
  if (evidence.kind === 'link_targets')
    return <LinkTargetList evidence={evidence} crawlId={crawlId} />;
  if (evidence.pages.length === 0)
    return (
      <StateBlock
        kind="empty"
        inline
        message={evidence.total > 0 ? 'Affected pages not recorded.' : 'No affected URLs found.'}
      />
    );
  const hidden = evidence.total - evidence.pages.length;
  return (
    <>
      {evidence.sections.length > 0 ? (
        <SectionBleed as="ul" rows>
          {evidence.sections.map((section) => (
            <Inline as="li" key={section.pathPrefix} wrap justify="between">
              <ClampText text="body" box="flex">
                {section.pathPrefix}
              </ClampText>
              <Text variant="caption" numeric>
                {pageCountLabel(section.pageCount)}
              </Text>
            </Inline>
          ))}
        </SectionBleed>
      ) : null}
      <SectionBleed as="ul" rows>
        {evidence.pages.map((page) => (
          <Stack as="li" gap="tight" key={page.siteUrlId}>
            <AffectedPageLink
              crawlId={crawlId}
              siteUrlId={page.siteUrlId}
              title={page.title}
              url={page.url}
              pageKind={page.pageKind}
            />
          </Stack>
        ))}
      </SectionBleed>
      {hidden > 0 ? (
        <SectionFooter>
          <Text as="p" variant="caption">
            Showing {evidence.pages.length} of {evidence.total} pages.
          </Text>
        </SectionFooter>
      ) : null}
    </>
  );
}

function DuplicateSetList({
  evidence,
  crawlId,
}: Readonly<{
  evidence: Extract<SiteLevelEvidence, { kind: 'duplicate_sets' }>;
  crawlId: string;
}>) {
  if (evidence.sets.length === 0)
    return (
      <StateBlock
        kind="empty"
        inline
        message={evidence.total === 0 ? 'No affected URLs found.' : 'Affected pages not recorded.'}
      />
    );
  const shown = evidence.sets.reduce((sum, set) => sum + set.pages.length, 0);
  return (
    <>
      <SectionBleed as="ul" rows>
        {evidence.sets.map((set) => (
          <Stack as="li" gap="tight" key={set.pages[0]?.siteUrlId ?? set.text}>
            <ClampText text="body">
              {`These ${pageCountLabel(set.pageCount)} share “${set.text}”`}
            </ClampText>
            {set.pages.length < set.pageCount ? <Text variant="caption">Including:</Text> : null}
            <Stack as="ul" gap="item">
              {set.pages.map((page) => (
                <Inline as="li" key={page.siteUrlId} box="target">
                  <AffectedPageLink
                    crawlId={crawlId}
                    siteUrlId={page.siteUrlId}
                    title={page.title}
                    url={page.url}
                    pageKind={page.pageKind}
                  />
                </Inline>
              ))}
            </Stack>
          </Stack>
        ))}
      </SectionBleed>
      {shown < evidence.total ? (
        <SectionFooter>
          <Text as="p" variant="caption">
            Showing {shown} of {evidence.total} pages.
          </Text>
        </SectionFooter>
      ) : null}
    </>
  );
}

function LinkTargetList({
  evidence,
  crawlId,
}: Readonly<{
  evidence: Extract<SiteLevelEvidence, { kind: 'link_targets' }>;
  crawlId: string;
}>) {
  if (evidence.targets.length === 0)
    return (
      <StateBlock
        kind="empty"
        inline
        message={evidence.total === 0 ? 'No affected links found.' : 'Affected links not recorded.'}
      />
    );
  return (
    <SectionBleed as="ul" rows>
      {evidence.targets.map((target) => {
        const origin = originOf(target.url);
        const hidden = target.pageCount - target.pages.length;
        return (
          <Stack as="li" gap="tight" key={target.url}>
            <ClampText text="body">
              {`${sitePath(target.url, origin)} → ${linkOutcomeLabel(target.outcome, origin)}`}
            </ClampText>
            <Text variant="caption" numeric>
              On {pageCountLabel(target.pageCount)}
              {hidden > 0 ? ', including:' : ':'}
            </Text>
            <Stack as="ul" gap="item">
              {target.pages.map((page) => (
                <Inline as="li" key={page.siteUrlId} box="target">
                  <AffectedPageLink
                    crawlId={crawlId}
                    siteUrlId={page.siteUrlId}
                    title={page.title}
                    url={page.url}
                    pageKind={page.pageKind}
                  />
                </Inline>
              ))}
            </Stack>
          </Stack>
        );
      })}
    </SectionBleed>
  );
}
