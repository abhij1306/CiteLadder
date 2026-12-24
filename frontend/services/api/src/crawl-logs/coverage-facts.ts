import { sql, type RawBuilder } from 'kysely';
import type { Database } from '../db/database.ts';
import type { CrawlScope } from './state.ts';

export type CoverageDay = {
  source_id: string;
  day: string;
  start: Date;
  end: Date;
  receipts: number;
  heartbeats: number;
  gap: number;
  drain_gap: number;
  catalog_versions: string[];
  evidence: boolean;
  scanned: boolean;
  scan_complete: boolean;
  last_drain: Date | null;
};

type Window = {
  timeZone: string;
  floor: RawBuilder<Date>;
  now: Date;
  reportingDates: readonly string[] | null;
};

function batchWindow({ timeZone, reportingDates }: Window) {
  const [first] = reportingDates ?? [];
  const last = reportingDates?.at(-1);
  if (!first || !last) return sql<boolean>`true`;
  const from = sql<Date>`${first}::date::timestamp at time zone ${timeZone}`;
  const to = sql<Date>`(${last}::date + 1)::timestamp at time zone ${timeZone}`;
  return sql<boolean>`((received_at >= ${from} and received_at < ${to})
    or (drained and received_at >= ${to} and received_at < ${to} + interval '1 day')
    or (first_line_at < ${to} and last_line_at >= ${from}))`;
}

export async function coverageFacts(
  db: Database,
  scope: CrawlScope,
  window: Window,
): Promise<CoverageDay[]> {
  const { timeZone: tz, floor, now, reportingDates } = window;
  const owned = sql`workspace_id = ${scope.workspaceId}::uuid and project_id = ${scope.projectId}::uuid`;
  const selected = reportingDates
    ? sql<boolean>`d::date = any(${[...reportingDates]}::date[])`
    : sql<boolean>`true`;
  const minutes = (interval: RawBuilder<unknown>) =>
    sql<number>`(extract(epoch from ${interval}) / 60)::float8`;
  const { rows } = await sql<CoverageDay>`with days as materialized (
      select d::date as day, d::timestamp at time zone ${tz} as day_start,
        (d + interval '1 day')::timestamp at time zone ${tz} as day_end
      from generate_series(${floor}, (${now}::timestamptz at time zone ${tz})::date, interval '1 day') d
      where ${selected}
    ), batches as materialized (
      select source_id, received_at, (received_at at time zone ${tz})::date as day, heartbeat, drained,
        catalog_version, (first_line_at at time zone ${tz})::date as first_day,
        (last_line_at at time zone ${tz})::date as last_day
      from crawl_log_batches where ${owned} and status = 'accepted'
        and (lines_matched > 0 or lines_duplicate > 0 or lines_unmatched > 0 or heartbeat)
        and received_at >= (${floor}::timestamp at time zone ${tz}) and ${batchWindow(window)}
    ), receipts as (
      select source_id, day, count(*)::integer as receipts,
        (count(*) filter (where heartbeat))::integer as heartbeats,
        min(received_at) as first_at, max(received_at) as last_at,
        max(received_at - previous) as widest,
        min(received_at) filter (where drained) as first_drain,
        max(received_at) filter (where drained) as last_drain,
        max(received_at - previous_drain) filter (where drained) as widest_drain,
        array_agg(distinct catalog_version::text) as catalog_versions
      from (select *, lag(received_at) over (partition by source_id, day order by received_at) as previous,
          lag(received_at) over (partition by source_id, day, drained order by received_at) as previous_drain
        from batches) ordered
      group by source_id, day
    ), line_spans as (
      select distinct source_id, first_day, last_day from batches
      where first_day is not null and last_day is not null
    ), evidence as (
      select distinct source_id, days.day from line_spans join days on days.day between first_day and last_day
    ), scans as (
      select u.source_id, days.day,
        bool_or(u.status = 'completed' and scanned -> 'complete' = 'true'::jsonb) as complete
      from crawl_log_uploads u
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(u.scanned_dates) = 'array' then u.scanned_dates else '[]'::jsonb end) scanned
      join days on to_char(days.day, 'YYYY-MM-DD') = scanned ->> 'date'
      where u.workspace_id = ${scope.workspaceId}::uuid and u.project_id = ${scope.projectId}::uuid
        and u.updated_at >= (${floor}::timestamp at time zone ${tz})
      group by u.source_id, days.day
    ), drains as (
      select source_id, max(received_at) as last_drain from batches where drained group by source_id
    )
    select s.id as source_id, to_char(days.day, 'YYYY-MM-DD') as day, days.day_start as start, days.day_end as end,
      coalesce(r.receipts, 0) as receipts, coalesce(r.heartbeats, 0) as heartbeats,
      ${minutes(sql`coalesce(greatest(r.first_at - days.day_start, r.widest, days.day_end - r.last_at),
        days.day_end - days.day_start)`)} as gap,
      ${minutes(sql`coalesce(greatest(r.first_drain - days.day_start, r.widest_drain, days.day_end - r.last_drain),
        days.day_end - days.day_start)`)} as drain_gap,
      coalesce(r.catalog_versions, '{}') as catalog_versions, e.source_id is not null as evidence,
      sc.source_id is not null as scanned, coalesce(sc.complete, false) as scan_complete, dr.last_drain
    from crawl_log_sources s cross join days
    left join receipts r on r.source_id = s.id and r.day = days.day
    left join evidence e on e.source_id = s.id and e.day = days.day
    left join scans sc on sc.source_id = s.id and sc.day = days.day
    left join drains dr on dr.source_id = s.id
    where s.workspace_id = ${scope.workspaceId}::uuid and s.project_id = ${scope.projectId}::uuid
    order by s.id, days.day`.execute(db);
  return rows;
}
