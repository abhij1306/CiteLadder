import { FigureStrip, type FigureSegment } from '@/components/ui/figure-strip';
import type { CommandCenter, SiteHealthDashboard, Visibility } from '@citeladder/contracts';
import { isActiveCrawl } from '@citeladder/contracts/site-health';
import { formatCount, percentText, pluralCount } from '@/lib/format';
import type { Read } from '@/lib/overview/channels';
import { hostOf } from '@/lib/visibility/sources';

type Inputs = Readonly<{
  data: CommandCenter;
  visibility: Read<Visibility | null>;
  site: Read<SiteHealthDashboard>;
  live: number;
  channels: number;
}>;

const loading = (read: Read<unknown>) => read.kind === 'loading';

function visibilityFigure({ data, visibility }: Inputs): FigureSegment {
  const value = data.state.visibility.value;
  const counts = visibility.kind === 'loaded' ? visibility.data?.counts : undefined;
  const named =
    counts && counts.brand_responses !== null
      ? `Named in ${formatCount(counts.brand_responses)} of ${formatCount(counts.responses)} answers · Insights`
      : 'Insights';
  return {
    key: 'visibility',
    label: 'AI visibility',
    value: value === null ? null : percentText(value / 100),
    missingState: data.measurement ? 'unavailable' : 'not_run',
    sub: named,
  };
}

function citationsFigure({ data, visibility }: Inputs): FigureSegment {
  const totals = visibility.kind === 'loaded' ? visibility.data?.citation_totals : undefined;
  return {
    key: 'citations',
    label: 'Owned citations',
    loading: loading(visibility),
    value: totals
      ? `${formatCount(totals.owned_citations)} of ${formatCount(totals.citations)}`
      : null,
    missingState: data.measurement ? 'unavailable' : 'not_run',
    sub: `Cite ${hostOf(data.project.website_url) ?? data.project.website_url} · Sources`,
  };
}

const isRunning = (dashboard: SiteHealthDashboard | null) =>
  Boolean(dashboard?.crawl && isActiveCrawl(dashboard.crawl.status));

function readinessFigure({ site }: Inputs): FigureSegment {
  const dashboard = site.kind === 'loaded' ? site.data : null;
  const running = isRunning(dashboard);
  const summary = (dashboard?.last_result ?? dashboard)?.score_summary ?? null;
  const score = summary?.aeo_readiness_score ?? null;
  const source = running ? 'Crawl in progress' : 'Site health';
  const neverCrawled = dashboard !== null && !running && !dashboard.crawl?.completed_at;
  return {
    key: 'readiness',
    label: 'AEO readiness',
    loading: loading(site),
    value: score === null ? null : String(Math.round(score)),
    missingState: neverCrawled ? 'not_run' : 'unavailable',
    sub: summary ? `${pluralCount(summary.analyzed_count, 'page')} scored · ${source}` : source,
  };
}

function channelsFigure({ live, channels }: Inputs): FigureSegment {
  return {
    key: 'channels',
    label: 'Channels live',
    value: `${live} of ${channels}`,
    sub: live < channels ? 'Run or connect the rest below' : undefined,
  };
}

export function OverviewMetrics(props: Inputs) {
  return (
    <FigureStrip
      label="Overview figures"
      subLine
      segments={[
        visibilityFigure(props),
        citationsFigure(props),
        readinessFigure(props),
        channelsFigure(props),
      ]}
    />
  );
}
