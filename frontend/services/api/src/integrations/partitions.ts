import { sql } from 'kysely';
import type { Database } from '../db/database.ts';
import { record, strings } from '../db/json.ts';
import { compareText } from '../text-order.ts';
import { policy } from '../config.ts';
import { firstOf } from '../lists.ts';
import { integrationSettings } from './config.ts';

const searchConsoleFinalityDays = integrationSettings().sync_search_console_finality_days;

const landingDimensions = JSON.stringify(policy.integrations.datasets.ga4_landing_daily.dimensions);
const aliased = (alias: string, name: string) => sql.ref(`${alias}.${name}`);
const incompatibleLanding = (alias: string) => {
  const snapshot = aliased(alias, 'query_snapshot');
  return sql<boolean>`${aliased(alias, 'dataset')}='ga4_landing_daily'
  and ${snapshot} ? 'dimensions' and ${snapshot}->'dimensions' <> ${landingDimensions}::jsonb`;
};

const complete = sql<boolean>`a.id is not null and (r.status = 'succeeded' or a.query_snapshot->>'partition_complete' = 'true')
  and not exists (select 1 from integration_import_artifacts bad
    where bad.workspace_id=r.workspace_id and bad.sync_run_id=r.id and bad.dataset=a.dataset
      and (bad.extract_metadata->>'truncated' = 'true' or ${incompatibleLanding('bad')}))`;

const selection = (scope = sql<boolean>`true`) => sql`
    select p.workspace_id,p.project_id,p.property_ref,p.provider,p.dataset,d.day::date as day,
      max(p.resync_seq) as resync_seq
    from (select distinct r.workspace_id,r.project_id,r.property_ref,a.provider,a.dataset,r.resync_seq,
        r.window_start,r.window_end
      from integration_sync_runs r
      join integration_import_artifacts a on a.workspace_id=r.workspace_id and a.sync_run_id=r.id
      where ${complete} and ${scope}) p
    cross join lateral generate_series(p.window_start::date - 1,p.window_end::date + 1,interval '1 day') d(day)
    where d.day::date between p.window_start and p.window_end
    group by p.workspace_id,p.project_id,p.property_ref,p.provider,p.dataset,d.day::date`;

type ProjectScope = Readonly<{ workspaceId: string; projectId: string }>;
const ownedRuns = (scope: ProjectScope) =>
  sql<boolean>`r.workspace_id=${scope.workspaceId}::uuid and r.project_id=${scope.projectId}::uuid`;

export function selectedPartition(scope: ProjectScope, alias = 'integration_metric_rows') {
  const col = (name: string) => aliased(alias, name);
  return sql<boolean>`(${col('workspace_id')},${col('project_id')},${col('property_ref')},${col('provider')},
      ${col('dataset')},${col('date')},${col('resync_seq')}) in (${selection(ownedRuns(scope))})`;
}

export type SelectedPartition = {
  property_ref: string;
  provider: string;
  dataset: string;
  day: string;
  resync_seq: number;
};
export async function selectedPartitions(
  db: Database,
  scope: PartitionScope & { datasets: readonly string[]; dayFirst?: boolean },
) {
  const order = scope.dayFirst
    ? sql`day,property_ref,provider,dataset`
    : sql`property_ref,provider,dataset,day`;
  const result = await sql<SelectedPartition>`select property_ref,provider,dataset,
      to_char(day,'YYYY-MM-DD') as day,resync_seq
    from (${selection(sql`${ownedRuns(scope)} and a.dataset = any(${[...scope.datasets]}::text[])`)}) s
    where day between ${scope.start}::date and ${scope.end}::date
    order by ${order}`.execute(db);
  return result.rows;
}

type PageCursor = { dimension_key: string; id: string };
export function inPartition(
  partition: SelectedPartition,
  after: PageCursor | null,
  alias = 'integration_metric_rows',
) {
  const col = (name: string) => aliased(alias, name);
  const page = after
    ? sql`(${col('dimension_key')},${col('id')}) > (${after.dimension_key},${after.id}::uuid)`
    : sql`true`;
  return sql<boolean>`${col('property_ref')}=${partition.property_ref}
    and ${col('provider')}=${partition.provider} and ${col('dataset')}=${partition.dataset}
    and ${col('date')}=${partition.day}::date and ${col('resync_seq')}=${partition.resync_seq}
    and ${page}`;
}

export async function* partitionBatches<R extends PageCursor>(
  partitions: readonly SelectedPartition[],
  fetch: (partition: SelectedPartition, after: PageCursor | null) => Promise<R[]>,
  limit: number,
): AsyncGenerator<{ partition: SelectedPartition; rows: R[] }> {
  for (const partition of partitions) {
    let after: R | null = null;
    for (;;) {
      const rows: R[] = await fetch(partition, after); // NOSONAR
      if (rows.length > 0) yield { partition, rows };
      const last = rows.at(-1);
      if (rows.length < limit || !last) break;
      after = last;
    }
  }
}

export type PartitionScope = { workspaceId: string; projectId: string; start: string; end: string };
export async function partitionEpoch(
  db: Database,
  scope: Pick<PartitionScope, 'workspaceId' | 'projectId'>,
  datasets?: readonly string[],
) {
  const consumed = datasets ? sql`a.dataset = any(${[...datasets]}::text[])` : sql`true`;
  const result = await sql<{ epoch: string }>`select md5(coalesce(string_agg(
    r.id::text || ':' || r.status || ':' || a.id::text, ',' order by r.id,a.id),'')) as epoch
    from integration_sync_runs r join integration_import_artifacts a
      on a.workspace_id=r.workspace_id and a.sync_run_id=r.id
    where r.workspace_id=${scope.workspaceId}::uuid and r.project_id=${scope.projectId}::uuid
      and ${consumed} and ${complete}`.execute(db);
  return firstOf(result.rows, 'the partition epoch aggregate row').epoch;
}
export async function partitionAnchor(
  db: Database,
  workspaceId: string,
  projectId: string,
  dataset: string,
) {
  const result = await sql<{
    day: string | null;
  }>`select to_char(max(r.window_end),'YYYY-MM-DD') as day
    from integration_sync_runs r join integration_import_artifacts a on a.workspace_id=r.workspace_id and a.sync_run_id=r.id
    where r.workspace_id=${workspaceId}::uuid and r.project_id=${projectId}::uuid and a.dataset=${dataset} and ${complete}`.execute(
    db,
  );
  return result.rows[0]?.day ?? null;
}

export async function importedDayCount(
  db: Database,
  scope: PartitionScope,
  datasets: readonly string[],
) {
  if (datasets.length === 0) return 0;
  const result = await sql<{ days: number }>`with covered as materialized (
      select distinct greatest(r.window_start::date,${scope.start}::date) as first_day,
        least(r.window_end::date,${scope.end}::date) as last_day
      from integration_sync_runs r join integration_import_artifacts a on a.workspace_id=r.workspace_id and a.sync_run_id=r.id
      where r.workspace_id=${scope.workspaceId}::uuid and r.project_id=${scope.projectId}::uuid
        and a.dataset in (${sql.join(datasets)}) and ${complete})
    select count(distinct d.day)::integer as days from covered c
      cross join lateral generate_series(c.first_day,c.last_day,interval '1 day') d(day)`.execute(
    db,
  );
  return firstOf(result.rows, 'the imported day count row').days;
}

const searchConsoleDay = policy.traffic.DATASET_GSC_DAY_DAILY;
const latestSearchConsoleRow = (workspaceId: string, projectId: string) =>
  sql<string | null>`(select max(m.date) from integration_metric_rows m
    where m.workspace_id=${workspaceId}::uuid and m.project_id=${projectId}::uuid
      and m.dataset=${searchConsoleDay} and ${selectedPartition({ workspaceId, projectId }, 'm')})`;

export async function searchConsoleAnchor(db: Database, workspaceId: string, projectId: string) {
  const result = await sql<{
    day: string | null;
  }>`select to_char(${latestSearchConsoleRow(workspaceId, projectId)},'YYYY-MM-DD') as day`.execute(
    db,
  );
  return (
    result.rows[0]?.day ?? (await partitionAnchor(db, workspaceId, projectId, searchConsoleDay))
  );
}

export async function mappedProviders(
  db: Database,
  scope: Pick<PartitionScope, 'workspaceId' | 'projectId'>,
): Promise<ReadonlySet<string>> {
  const rows = await db
    .selectFrom('integration_property_mappings')
    .select('provider')
    .distinct()
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('status', '=', 'active')
    .execute();
  return new Set(rows.map((row) => row.provider));
}

export const datasetProvider = (dataset: string) => dataset.split('_')[0] ?? dataset;

const revisionNotes = new Set(['partition_fallback', 'extract_contract_mismatch']);

export type DayQuality = {
  day: string;
  revision: number | null;
  flags: readonly string[];
  not_yet_reported: boolean;
};

export function observesZero(quality: DayQuality) {
  return (
    quality.revision !== null &&
    !quality.not_yet_reported &&
    quality.flags.every((flag) => revisionNotes.has(flag))
  );
}

export async function partitionQuality(db: Database, scope: PartitionScope, dataset: string) {
  const provider = datasetProvider(dataset);
  const lagging =
    provider === 'gsc'
      ? sql<boolean>`coalesce(d.day > (select day from search_console),false)`
      : sql<boolean>`false`;
  const unfinalized =
    provider === 'gsc'
      ? sql<boolean>`coalesce(bool_or(s.revision is not null
          and (select day from search_console) is not null
          and coalesce(rp.through < d.day,true)
          and d.day > (v.fetched_at at time zone ${policy.integrations.reporting_time_zones.gsc})::date
            - ${searchConsoleFinalityDays}::integer),false)`
      : sql<boolean>`false`;
  const reported =
    provider === 'gsc'
      ? sql`select property_ref,resync_seq,max(date)::date as through from integration_metric_rows
          where workspace_id=${scope.workspaceId}::uuid and project_id=${scope.projectId}::uuid
            and provider='gsc' and dataset=${searchConsoleDay}
          group by property_ref,resync_seq`
      : sql`select null::text as property_ref,null::integer as resync_seq,null::date as through where false`;
  const result = await sql<{
    day: string;
    revision: number | null;
    not_yet_reported: boolean;
    flags: unknown;
    artifact_ids: unknown;
    reporting_timezone: string | null;
    currency_code: string | null;
    excluded_hosts: number;
  }>`
    with days as (select d::date as day from generate_series(${scope.start}::date,${scope.end}::date,interval '1 day') d),
    search_console as (select ${provider === 'gsc' ? latestSearchConsoleRow(scope.workspaceId, scope.projectId) : sql`null::date`} as day),
    revisions as (select d.day,r.resync_seq,r.property_ref,a.id,a.extract_metadata,a.fetched_at,${complete} as complete,
      ${incompatibleLanding('a')} as incompatible, r.status='succeeded' as succeeded
      from days d join integration_sync_runs r on d.day between r.window_start and r.window_end
      join integration_connections connection on connection.id=r.connection_id and connection.workspace_id=r.workspace_id
      join integration_import_artifacts a on a.workspace_id=r.workspace_id and a.sync_run_id=r.id and a.dataset=${dataset}
      where r.workspace_id=${scope.workspaceId}::uuid and r.project_id=${scope.projectId}::uuid and connection.provider=${provider}),
    -- A newer revision is one that completed this dataset, or a successful run
    -- whose extract was unusable. A run still in flight, failed or cancelled
    -- before completing the dataset does not supersede the selected partition.
    selected as (select day,property_ref,max(resync_seq) filter(where complete) as revision,
      max(resync_seq) filter(where complete or succeeded) as newest
      from revisions group by day,property_ref),
    -- Each revision's latest reported Search Console day.
    reported as (${reported})
    select to_char(d.day,'YYYY-MM-DD') as day,max(s.revision) as revision,
      ${lagging} or ${unfinalized} as not_yet_reported,
      coalesce(jsonb_agg(distinct f.flag) filter(where f.flag is not null),'[]')
        || case when count(distinct v.extract_metadata->>'timeZone')>1 then '["timezone_mismatch"]'::jsonb else '[]'::jsonb end
        || case when count(distinct v.extract_metadata->>'currencyCode')>1 then '["currency_mismatch"]'::jsonb else '[]'::jsonb end as flags,
      coalesce(jsonb_agg(distinct v.id) filter(where v.id is not null),'[]') as artifact_ids,
      case when count(distinct v.extract_metadata->>'timeZone')=1 then min(v.extract_metadata->>'timeZone') end as reporting_timezone,
      case when count(distinct v.extract_metadata->>'currencyCode')=1 then min(v.extract_metadata->>'currencyCode') end as currency_code,
      (select coalesce(sum((q.extract_metadata->'excluded_host_rows_by_date'->>to_char(q.day,'YYYY-MM-DD'))::integer),0)::integer from revisions q
        join selected qs on qs.day=q.day and qs.property_ref=q.property_ref and qs.revision=q.resync_seq where q.day=d.day) as excluded_hosts
    from days d left join selected s on s.day=d.day
      left join reported rp on rp.property_ref=s.property_ref and rp.resync_seq=s.revision
      left join revisions v on v.day=s.day and v.property_ref=s.property_ref and v.resync_seq=s.revision
      left join lateral (select jsonb_array_elements_text(coalesce(v.extract_metadata->'analytics_quality','[]')) as flag
        union select 'partition_fallback' where s.newest>s.revision
        union select 'extract_contract_mismatch' where exists(select 1 from revisions old
          where old.day=d.day and old.property_ref=s.property_ref and old.resync_seq=s.newest and old.incompatible)
        union select 'unavailable' where s.revision is null and not ${lagging}) f on true
    group by d.day order by d.day`.execute(db);
  return result.rows.map((r) => ({
    ...r,
    flags: strings(r.flags).sort(compareText),
    artifact_ids: strings(r.artifact_ids).sort(compareText),
  }));
}

export function extractMetadata(
  payload: Record<string, unknown>,
  invalidRows: boolean,
  provider = 'ga4',
) {
  const metadata = record(payload.metadata);
  let timeZone = typeof metadata.timeZone === 'string' ? metadata.timeZone : null;
  if (timeZone) {
    try {
      new Intl.DateTimeFormat('en', { timeZone });
    } catch {
      timeZone = null;
    }
  }
  const currencyCode =
    typeof metadata.currencyCode === 'string' && /^[A-Z]{3}$/u.test(metadata.currencyCode)
      ? metadata.currencyCode
      : null;
  const sampling = Array.isArray(metadata.samplingMetadatas) ? metadata.samplingMetadatas : [];
  const flags = [
    metadata.subjectToThresholding === true && 'thresholding',
    metadata.dataLossFromOtherRow === true && 'other_row_loss',
    sampling.length > 0 && 'sampling',
    invalidRows && 'invalid_rows',
    provider === 'ga4' && !timeZone && 'metadata_unavailable',
  ].filter((v): v is string => typeof v === 'string');
  return {
    timeZone,
    currencyCode,
    subjectToThresholding: metadata.subjectToThresholding ?? null,
    dataLossFromOtherRow: metadata.dataLossFromOtherRow ?? null,
    samplingMetadatas: sampling,
    analytics_quality: flags,
    truncated: invalidRows,
  };
}
