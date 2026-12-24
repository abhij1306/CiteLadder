import { blake2b } from '@noble/hashes/blake2.js';
import { sql } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { isoDateText } from '../db/timestamps.ts';
import { WorkspaceScope } from '../db/workspace-scope.ts';
import { record } from '../db/json.ts';
import { hash } from '../crypto-text.ts';
import {
  inPartition,
  partitionBatches,
  selectedPartitions,
  type PartitionScope,
  type SelectedPartition,
} from '../integrations/partitions.ts';
import type { MetricRow } from './accumulators.ts';
import type { TrafficProjectionBuilder } from './projection.ts';

const p = policy.traffic;

export class DemandRevision {
  private count = 0;
  private digest = 0n;
  private readonly start: string;
  private readonly end: string;
  constructor(start: string, end: string) {
    this.start = start;
    this.end = end;
  }
  add(row: Pick<MetricRow, 'id' | 'date'>) {
    if (row.date < this.start || row.date > this.end) return;
    this.count += 1;
    this.digest ^= BigInt(
      `0x${Buffer.from(blake2b(new TextEncoder().encode(row.id), { dkLen: 16 })).toString('hex')}`,
    );
  }
  revision() {
    return hash(
      JSON.stringify({
        metric_row_count: this.count,
        metric_row_digest: this.digest.toString(16).padStart(32, '0'),
        window: [this.start, this.end],
      }),
    ).slice(0, 24);
  }
}

export async function* metricRowBatches(
  db: Database,
  scope: Pick<PartitionScope, 'workspaceId' | 'projectId'>,
  partitions: readonly SelectedPartition[],
) {
  const size = p.TRAFFIC_PARTITION_READ_ROWS;
  const artifacts = new Map<string, string>();
  const shared = (id: string) => {
    const known = artifacts.get(id);
    if (known === undefined) artifacts.set(id, id);
    return known ?? id;
  };
  const fetch = async (partition: SelectedPartition, after: Parameters<typeof inPartition>[1]) =>
    (
      await new WorkspaceScope(scope.workspaceId)
        .selectFrom(db, 'integration_metric_rows')
        .select([
          'id',
          'property_ref',
          'provider',
          'dataset',
          'dimension_key',
          'metrics',
          'source_artifact_id',
          'resync_seq',
          isoDateText(sql.ref('date')).as('day'),
        ])
        .where('project_id', '=', scope.projectId)
        .where(inPartition(partition, after))
        .orderBy('dimension_key')
        .orderBy('id')
        .limit(size)
        .execute()
    ).map(({ day, ...r }): MetricRow => ({
      ...r,
      date: day,
      metrics: record(r.metrics),
      source_artifact_id: shared(r.source_artifact_id),
    }));
  yield* partitionBatches(partitions, fetch, size);
}

export async function scanWindow(
  db: Database,
  scope: PartitionScope,
  input: Readonly<{
    builder: TrafficProjectionBuilder;
    demand: DemandRevision | null;
    checkCancelled: (boundary: string) => Promise<void>;
  }>,
) {
  const partitions = await selectedPartitions(db, {
    ...scope,
    datasets: p.TRAFFIC_PROJECTED_DATASETS,
  });
  for await (const { rows } of metricRowBatches(db, scope, partitions)) {
    await input.checkCancelled('metric-row batch');
    input.builder.addBatch(rows, true);
    for (const row of rows) input.demand?.add(row);
  }
  input.builder.finish();
}
