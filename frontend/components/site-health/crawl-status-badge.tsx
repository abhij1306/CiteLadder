import { Inline } from '@/components/ui/layout';
import { Notice } from '@/components/ui/notice';
import { StatusMark } from '@/components/ui/status-mark';
import { CRAWL_STATES, crawlDisplayStatus } from '@/lib/site-health/status';
import type { SiteCrawl } from '@citeladder/contracts';

type CrawlState = Pick<SiteCrawl, 'status' | 'partial_reason'>;

export function CrawlStatusBadge({ crawl }: Readonly<{ crawl: CrawlState }>) {
  const state = CRAWL_STATES[crawlDisplayStatus(crawl)];
  return (
    <StatusMark variant="run-status" value={state.badge}>
      {state.label}
    </StatusMark>
  );
}

export function CrawlRunNotice({
  crawl,
  message,
  tone = 'info',
}: Readonly<{ crawl: CrawlState; message: string; tone?: 'info' | 'warning' }>) {
  return (
    <Notice tone={tone} glyph={false}>
      <Inline wrap>
        <CrawlStatusBadge crawl={crawl} />
        <span>{message}</span>
      </Inline>
    </Notice>
  );
}
