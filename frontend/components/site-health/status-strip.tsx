import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { Inline, Stack } from '@/components/ui/layout';
import { Absence } from '@/components/ui/absence';
import type { SiteCrawl } from '@citeladder/contracts';
import { useDisplayTimeZone } from '@/lib/display-timezone';
import { endSentence, formatCount, formatDisplayTimestamp } from '@/lib/format';
import { ICONS } from '@/lib/icons';
import { CrawlRunNotice, CrawlStatusBadge } from '@/components/site-health/crawl-status-badge';
import { crawlFailureCopy, dashboardRunNotice } from '@/lib/site-health/run-notice';
import {
  canShowDiscoveredTotal,
  discoveryProgressLabel,
  isDiscoveryTerminal,
  type SiteHealthPhase,
} from '@/lib/site-health/status';
import { PageTabEnd } from '@/components/templates/page-tab-end';
import { Notice } from '@/components/ui/notice';
import { Section } from '@/components/ui/section';
import { StateBlock } from '@/components/ui/state-block';
import { Text } from '@/components/ui/typography';
import { ClampText } from '@/components/ui/clamp-text';

/**
 * Always-mounted status row of the canonical Site Health screen.
 *
 * ONE compact row (badge + narration + inline counters) that narrates the
 * whole lifecycle in place below the score cards — discovery counts while
 * discovering, audit progress while analyzing, and the run-outcome notice
 * (`dashboardRunNotice`) for a run that did not complete cleanly. The row
 * changes CONTENT, never the screen: no phase mounts or unmounts the region,
 * and progress is never a separate panel that pushes the results around.
 */
export function StatusStrip({
  crawl,
  selected = false,
  phase,
  cancelPending,
  startPending,
  onRerun,
}: Readonly<{
  crawl: SiteCrawl | null;
  selected?: boolean;
  phase: SiteHealthPhase;
  cancelPending: boolean;
  onRerun?: () => void;
  startPending: boolean;
}>) {
  return (
    <div className="grid empty:hidden" data-testid="status-strip">
      <StripContent
        crawl={crawl}
        selected={selected}
        phase={phase}
        cancelPending={cancelPending}
        startPending={startPending}
        onRerun={onRerun}
      />
    </div>
  );
}

function StripContent({
  crawl,
  selected,
  phase,
  cancelPending,
  startPending,
  onRerun,
}: Readonly<{
  crawl: SiteCrawl | null;
  selected?: boolean;
  phase: SiteHealthPhase;
  cancelPending: boolean;
  startPending: boolean;
  onRerun?: () => void;
}>) {
  if (startPending) {
    return <Notice tone="info">{crawl ? 'Starting a fresh crawl.' : 'Starting crawl.'}</Notice>;
  }

  if (phase === 'resolving') return null;

  if (!crawl || phase === 'empty') {
    return <StateBlock kind="empty" icon={ICONS.siteHealth} heading="No crawl yet" />;
  }

  if (phase === 'discovering') {
    return <DiscoveryStrip crawl={crawl} cancelPending={cancelPending} />;
  }

  if (phase === 'analyzing') {
    return <AnalysisStrip crawl={crawl} cancelPending={cancelPending} />;
  }

  if (phase === 'terminal')
    return <TerminalNotice crawl={crawl} selected={selected} onRerun={onRerun} />;
  return <DashboardNotice crawl={crawl} selected={selected} />;
}

function terminalMessage(
  status: SiteCrawl['status'],
  failure: ReturnType<typeof crawlFailureCopy> | null,
): string {
  if (status === 'cancelled') return 'This crawl was cancelled before it produced results.';
  if (failure) return [endSentence(failure.reason), failure.guidance].filter(Boolean).join(' ');
  return 'This crawl ended before it produced results. Run a new crawl to try again.';
}

function useCrawlName(crawl: SiteCrawl, selected?: boolean) {
  const timeZone = useDisplayTimeZone();
  const ranAt = crawl.completed_at ?? crawl.started_at ?? crawl.created_at;
  return `${selected ? 'Selected' : 'Latest'} crawl · ${formatDisplayTimestamp(ranAt, timeZone)}`;
}

function TerminalNotice({
  crawl,
  selected,
  onRerun,
}: Readonly<{ crawl: SiteCrawl; selected?: boolean; onRerun?: () => void }>) {
  const name = useCrawlName(crawl, selected);
  const failure = crawl.status === 'failed' ? crawlFailureCopy(crawl) : null;
  const outcome = terminalMessage(crawl.status, failure);
  const message = selected ? `${name}. ${outcome}` : outcome;
  if (failure)
    return (
      <Notice
        kind="mutation"
        notice={{ message, retryable: false }}
        recovery={
          onRerun ? (
            <Button type="button" variant="secondary" onClick={onRerun}>
              Crawl again
            </Button>
          ) : undefined
        }
      />
    );
  return <CrawlRunNotice crawl={crawl} message={message} />;
}

function DashboardNotice({ crawl, selected }: Readonly<{ crawl: SiteCrawl; selected?: boolean }>) {
  const narration = useCrawlName(crawl, selected);
  const notice = dashboardRunNotice(crawl);
  if (notice)
    return (
      <CrawlRunNotice
        crawl={crawl}
        message={selected ? `${narration}. ${notice.message}` : notice.message}
        tone={notice.tone}
      />
    );
  return (
    <PageTabEnd fallback={<ProgressRow crawl={crawl} narration={narration} counts={[]} />}>
      <Inline as="span">
        <CrawlStatusBadge crawl={crawl} />
        <ClampText>{narration}</ClampText>
      </Inline>
    </PageTabEnd>
  );
}

/**
 * The shared one-row shell: status badge + live narration on the left, the
 * inline counters on the right, wrapping on narrow screens. Extra content
 * (count-fetch warnings) stacks compactly underneath.
 */
function ProgressRow({
  crawl,
  narration,
  counts,
  children,
}: Readonly<{
  crawl: SiteCrawl;
  narration: string;
  counts: readonly ProgressCount[];
  children?: ReactNode;
}>) {
  return (
    <Section aria-label="Crawl status">
      <Stack>
        <Inline gap="meta" justify="between">
          <Inline gap="item">
            <CrawlStatusBadge crawl={crawl} />
            <Text variant="body" box="shrink" aria-live="polite">
              {narration}
            </Text>
          </Inline>
          <Inline as="dl" gap="meta" hideEmpty>
            {counts.map((count) => (
              <Inline key={count.label} gap="item">
                <Text as="dt" variant="description">
                  {count.label}
                </Text>
                <Text as="dd" variant="body" numeric>
                  {count.value === null ? (
                    <Absence state="not_measured" />
                  ) : (
                    formatCount(count.value)
                  )}
                </Text>
              </Inline>
            ))}
          </Inline>
        </Inline>
        {children}
      </Stack>
    </Section>
  );
}

function DiscoveryStrip({
  crawl,
  cancelPending,
}: Readonly<{
  crawl: SiteCrawl;
  cancelPending: boolean;
}>) {
  const showTotal = canShowDiscoveredTotal(crawl);
  let narration: string;
  if (cancelPending) {
    narration = 'Stopping crawl…';
  } else {
    narration = discoveryProgressLabel(crawl);
  }

  const counts: ProgressCount[] = [];
  if (showTotal && crawl.total_url_count !== null) {
    counts.push({ label: 'Total discovered', value: crawl.total_url_count });
  }

  return <ProgressRow crawl={crawl} narration={narration} counts={counts} />;
}

function AnalysisStrip({
  crawl,
  cancelPending,
}: Readonly<{ crawl: SiteCrawl; cancelPending: boolean }>) {
  return (
    <ProgressRow
      crawl={crawl}
      narration={analysisNarration(crawl, cancelPending)}
      counts={analysisCounts(crawl)}
    />
  );
}

type ProgressCount = { label: string; value: number | null };

function analysisNarration(crawl: SiteCrawl, cancelPending: boolean): string {
  if (cancelPending) return 'Cancelling…';
  if (crawl.counters.activity.state === 'waiting') {
    return crawl.counters.activity.reason === 'host_gate'
      ? 'Waiting for the site host'
      : 'Waiting to retry';
  }
  if (crawl.counters.activity.state === 'stalled') return 'Stalled. Recovery is pending.';
  return !crawl.sample_mode && !isDiscoveryTerminal(crawl.discovery_status)
    ? 'Auditing monitored pages; discovery is re-scanning'
    : 'Auditing monitored pages';
}

function analysisCounts(crawl: SiteCrawl): ProgressCount[] {
  const { counters } = crawl;
  const fixed: ProgressCount[] = [];
  const robots = counters.failure_breakdown.robots_denied;
  if (robots > 0) {
    fixed.push({ label: 'Blocked by robots.txt', value: robots });
  }
  return [
    ...fixed,
    ...(['http_4xx', 'http_5xx', 'timeout'] as const)
      .filter((code) => counters.failure_breakdown[code] > 0)
      .map((code) => ({
        label: FAILURE_LABELS[code],
        value: counters.failure_breakdown[code],
      })),
  ];
}

const FAILURE_LABELS = {
  http_4xx: 'HTTP 4xx',
  http_5xx: 'HTTP 5xx',
  timeout: 'Timeouts',
} as const;
