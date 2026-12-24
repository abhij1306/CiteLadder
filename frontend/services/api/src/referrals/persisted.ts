import { sql } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { isoDateText } from '../db/timestamps.ts';
import {
  inPartition,
  partitionBatches,
  selectedPartitions,
  type PartitionScope,
  type SelectedPartition,
} from '../integrations/partitions.ts';
import type { NonEmpty } from '../lists.ts';

const SOURCE_MEDIUM = policy.referrals.datasets.source_medium_daily;
const BATCH_SIZE = 500;
const arities: Record<string, number> = Object.fromEntries(
  Object.entries(policy.integrations.datasets).map(([name, dataset]) => [
    name,
    dataset.dimensions.length,
  ]),
);

export function dimensionParts(dataset: string, dimensionKey: string): NonEmpty<string> {
  const split = dimensionKey.split(policy.integrations.dimension_separator);
  const arity = arities[dataset];
  if (arity === undefined) throw new Error(`Unknown integration dataset: ${dataset}`);
  return [
    split.slice(0, split.length - arity + 1).join(policy.integrations.dimension_separator),
    ...split.slice(split.length - arity + 1),
  ];
}

export type ClassifiedRow = {
  dataset: string;
  property_ref: string;
  date: string;
  dimension_key: string;
  is_ai_referral: boolean;
  ai_source: string;
};

const key = (propertyRef: string, day: string, source: string, medium: string) =>
  JSON.stringify([propertyRef, day, source, medium]);

export class ReferralClassifications {
  private readonly sources = new Map<string, string | null>();

  constructor(rows: Iterable<ClassifiedRow>) {
    for (const row of rows) this.add(row);
  }

  add(row: ClassifiedRow) {
    const [source, medium = ''] = dimensionParts(row.dataset, row.dimension_key);
    this.sources.set(
      key(row.property_ref, row.date, source, medium),
      row.is_ai_referral ? row.ai_source : null,
    );
  }

  classified(row: { propertyRef: string; day: string; source: string; medium: string }): boolean {
    return this.sources.has(key(row.propertyRef, row.day, row.source, row.medium));
  }

  aiSource(propertyRef: string, day: string, source: string, medium: string): string | null {
    return this.sources.get(key(propertyRef, day, source, medium)) ?? null;
  }
}

export async function readAiReferralSources(
  db: Database,
  scope: PartitionScope,
): Promise<ReferralClassifications> {
  const partitions = await selectedPartitions(db, { ...scope, datasets: [SOURCE_MEDIUM] });
  const fetch = (
    partition: SelectedPartition,
    after: { id: string; dimension_key: string } | null,
  ) =>
    db
      .selectFrom('integration_metric_rows as row')
      .innerJoin('referral_events as event', (join) =>
        join
          .onRef('event.source_metric_row_id', '=', 'row.id')
          .on('event.workspace_id', '=', scope.workspaceId)
          .on('event.project_id', '=', scope.projectId),
      )
      .innerJoin('referral_classifications as classification', (join) =>
        join
          .onRef('classification.referral_event_id', '=', 'event.id')
          .on('classification.workspace_id', '=', scope.workspaceId)
          .on('classification.project_id', '=', scope.projectId),
      )
      .select([
        'row.id',
        'row.dataset',
        'row.property_ref',
        'row.dimension_key',
        isoDateText(sql.ref('row.date')).as('date'),
        'classification.is_ai_referral',
        'classification.ai_source',
      ])
      .where('row.workspace_id', '=', scope.workspaceId)
      .where('row.project_id', '=', scope.projectId)
      .where('classification.is_ai_referral', '=', true)
      .where(inPartition(partition, after, 'row'))
      .orderBy('row.dimension_key')
      .orderBy('row.id')
      .limit(BATCH_SIZE)
      .execute();
  const sources = new ReferralClassifications([]);
  for await (const batch of partitionBatches(partitions, fetch, BATCH_SIZE))
    for (const row of batch.rows) sources.add(row);
  return sources;
}
