import type { Selectable } from 'kysely';
import type { CrawlLogSources } from '../generated/db-schema.ts';
import { crawlLogs } from '../config/crawl-logs.ts';
import type { CoverageDay } from './coverage-facts.ts';

type Source = Selectable<CrawlLogSources>;

const liveAllDay = (source: Source, day: CoverageDay) =>
  source.created_at <= day.start &&
  source.verified_at !== null &&
  source.verified_at <= day.start &&
  (!source.revoked_at || source.revoked_at >= day.end);

const filterCurrentAllDay = (source: Source, day: CoverageDay) =>
  (!source.filter_confirmed_at || source.filter_confirmed_at <= day.start) &&
  day.catalog_versions.every((version) => version === source.filter_catalog_version);

export function pullCoverage(source: Source, day: CoverageDay) {
  const settings = crawlLogs.gcp_pull;
  if (!day.receipts) return { coverage: 'unknown', reason: 'no_data' } as const;
  if (!liveAllDay(source, day))
    return { coverage: 'partial', reason: 'pull_not_live_all_day' } as const;
  if (Number(source.declared_sample_rate) !== 1)
    return { coverage: 'partial', reason: 'pull_sampled' } as const;
  if (!filterCurrentAllDay(source, day))
    return { coverage: 'partial', reason: 'sink_filter_outdated' } as const;
  if (day.drain_gap > settings.max_pull_gap_minutes)
    return { coverage: 'partial', reason: 'pull_drain_gap' } as const;
  const settledAfter = day.end.getTime() + settings.pull_settle_minutes * 60000;
  if (!day.last_drain || day.last_drain.getTime() < settledAfter)
    return { coverage: 'partial', reason: 'pull_awaiting_settle' } as const;
  return { coverage: 'complete', reason: 'drained_unsampled_current_filter' } as const;
}
