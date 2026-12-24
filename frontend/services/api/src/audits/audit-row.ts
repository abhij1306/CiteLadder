import { sql } from 'kysely';

import type { Audits, Json } from '../generated/db-schema.ts';

export const frozenSettings = (column = 'configuration') => {
  const stored = sql.ref(column);
  return sql<Json | null>`CASE
    WHEN pg_column_size(${stored}) > 8000
      OR jsonb_typeof(${stored} #> '{commerce_measurement}') = 'object'
    THEN ${stored} #- '{commerce_measurement,targets}' ELSE ${stored} END`.as('configuration');
};

export const AUDIT_ROW = [
  'analyzer_version',
  'audit_scope',
  'benchmark_mode',
  'completed_at',
  'completed_count',
  'created_at',
  'error_message',
  'failed_count',
  'id',
  'launch_id',
  'market_id',
  'parent_audit_id',
  'project_id',
  'random_seed',
  'repair_key',
  'repetitions',
  'requested_count',
  'schedule_id',
  'scheduled_for',
  'started_at',
  'status',
  'summary',
  'system_instruction',
  'trigger',
  'updated_at',
  'workspace_id',
  frozenSettings(),
] as const satisfies readonly (keyof Audits | object)[];
