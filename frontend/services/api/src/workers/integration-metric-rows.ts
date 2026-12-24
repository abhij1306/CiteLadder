import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';

import { adoptReportingTimezone } from '../crawl-logs/state.ts';
import type { Database } from '../db/database.ts';
import { integrationPolicy } from '../integrations/config.ts';
import { selectedPartitions } from '../integrations/partitions.ts';
import type { normalizedRows } from '../integrations/normalize.ts';
import type { extractMetadata } from '../integrations/partitions.ts';
import { compareText } from '../text-order.ts';

const METRIC_INSERT_BATCH = 2_000;

type MetricRun = Readonly<{
  workspace_id: string;
  project_id: string;
  mapping_id: string;
  property_ref: string;
  resync_seq: number;
}>;

export async function insertMetricRows(
  trx: Database,
  input: Readonly<{
    run: MetricRun;
    provider: string;
    dataset: string;
    artifactId: string;
    rows: ReturnType<typeof normalizedRows>['rows'];
  }>,
): Promise<void> {
  const { run } = input;
  const rows = input.rows.toSorted(
    (a, b) => compareText(a.date, b.date) || compareText(a.dimension_key, b.dimension_key),
  );
  const createdAt = new Date();
  for (let index = 0; index < rows.length; index += METRIC_INSERT_BATCH) {
    await trx // NOSONAR
      .insertInto('integration_metric_rows')
      .values(
        rows.slice(index, index + METRIC_INSERT_BATCH).map((row) => ({
          id: randomUUID(),
          workspace_id: run.workspace_id,
          project_id: run.project_id,
          property_ref: run.property_ref,
          provider: input.provider,
          dataset: input.dataset,
          date: new Date(`${row.date}T00:00:00Z`),
          dimension_key: row.dimension_key,
          metrics: JSON.stringify(row.metrics),
          source_artifact_id: input.artifactId,
          resync_seq: run.resync_seq,
          importer_version: integrationPolicy.importer_version,
          created_at: createdAt,
        })),
      )
      .onConflict((conflict) =>
        conflict
          .columns([
            'project_id',
            'property_ref',
            'provider',
            'dataset',
            'date',
            'dimension_key',
            'resync_seq',
          ])
          .doNothing(),
      )
      .execute();
  }
}

export async function adoptGa4Metadata(
  trx: Database,
  run: MetricRun,
  metadata: ReturnType<typeof extractMetadata>,
): Promise<void> {
  const updated = await trx
    .updateTable('integration_property_mappings')
    .set({
      reporting_timezone: metadata.timeZone,
      currency_code: metadata.currencyCode,
    })
    .where('workspace_id', '=', run.workspace_id)
    .where('id', '=', run.mapping_id)
    .where(sql<boolean>`not exists (
      select 1 from integration_sync_runs newer
      join integration_import_artifacts artifact on artifact.workspace_id=newer.workspace_id and artifact.sync_run_id=newer.id
      where newer.workspace_id=${run.workspace_id}::uuid and newer.mapping_id=${run.mapping_id}::uuid
        and newer.resync_seq>${run.resync_seq} and artifact.provider='ga4')`)
    .returning('id')
    .executeTakeFirst();
  if (updated && metadata.timeZone) {
    await adoptReportingTimezone(
      trx,
      { workspaceId: run.workspace_id, projectId: run.project_id },
      metadata.timeZone,
    );
  }
}

type PrunedRun = Readonly<{
  id: string;
  workspace_id: string;
  project_id: string;
  property_ref: string;
  window_start: string;
  window_end: string;
}>;

export async function pruneSupersededMetricRows(
  db: Database,
  run: PrunedRun,
  signal?: AbortSignal,
): Promise<number> {
  const datasets = await db
    .selectFrom('integration_import_artifacts')
    .select('dataset')
    .distinct()
    .where('workspace_id', '=', run.workspace_id)
    .where('sync_run_id', '=', run.id)
    .execute();
  if (datasets.length === 0) return 0;
  const partitions = (
    await selectedPartitions(db, {
      workspaceId: run.workspace_id,
      projectId: run.project_id,
      start: run.window_start,
      end: run.window_end,
      datasets: datasets.map((row) => row.dataset),
    })
  ).filter((partition) => partition.property_ref === run.property_ref);
  const size = integrationPolicy.superseded_row_delete_batch;
  const chunk = integrationPolicy.superseded_partition_chunk;
  let deleted = 0;
  for (let index = 0; index < partitions.length; index += chunk) {
    const group = partitions.slice(index, index + chunk);
    for (;;) {
      signal?.throwIfAborted();
      const result = await sql`delete from integration_metric_rows where id in (
        select m.id from integration_metric_rows m
        join unnest(${group.map((p) => p.provider)}::text[], ${group.map((p) => p.dataset)}::text[],
          ${group.map((p) => p.day)}::date[], ${group.map((p) => p.resync_seq)}::integer[])
          as s(provider, dataset, day, resync_seq)
          on m.provider = s.provider and m.dataset = s.dataset and m.date = s.day
            and m.resync_seq < s.resync_seq
        where m.workspace_id = ${run.workspace_id}::uuid and m.project_id = ${run.project_id}::uuid
          and m.property_ref = ${run.property_ref}
        limit ${size})`.execute(db); // NOSONAR
      const count = Number(result.numAffectedRows ?? 0);
      deleted += count;
      if (count < size) break;
    }
  }
  return deleted;
}
