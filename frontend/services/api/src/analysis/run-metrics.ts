import { randomUUID } from 'node:crypto';
import type { Selectable } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import type {
  Audits,
  AuditPromptSnapshots,
  AuditTasks,
  ResponseAnalyses,
} from '../generated/db-schema.ts';
import { round } from '../numbers.ts';
import {
  aggregateRun,
  type Aggregate,
  type AggregateExecution,
  type UnresolvedEngines,
} from './aggregate.ts';
import type { scoringConfig } from './scoring.ts';

export type ScopedTask = Selectable<AuditTasks> & { cohort: string };

type Answers = {
  rows: AggregateExecution[];
  tasks: ScopedTask[];
  config: ReturnType<typeof scoringConfig>;
  engines: string[];
  unresolved: UnresolvedEngines;
};

function coverage(tasks: ScopedTask[], completed: number) {
  const succeeded = tasks.filter((t) => t.status === 'succeeded').length;
  return {
    requested: tasks.length,
    completed,
    failed: tasks.filter((t) => t.status === 'failed').length,
    not_run: tasks.filter((t) => !['succeeded', 'failed'].includes(t.status)).length,
    unavailable: Math.max(0, succeeded - completed),
    rate: tasks.length ? completed / tasks.length : null,
  };
}

function cohortMetrics(
  { rows, tasks, config, engines, unresolved }: Answers,
  cohorts: readonly string[],
  name: string,
) {
  const eligible = rows.filter((r) => cohorts.includes(r.cohort)),
    eligibleTasks = tasks.filter((t) => cohorts.includes(t.cohort));
  const aggregate = aggregateRun(eligible, config, unresolved);
  return {
    ...aggregate,
    cohort: name,
    coverage: coverage(eligibleTasks, aggregate.total_completed),
    per_engine: Object.fromEntries(
      engines.map((engine) => {
        const value = aggregateRun(
          eligible.filter((r) => r.logical_engine === engine),
          config,
          unresolved,
        );
        return [
          engine,
          {
            ...value,
            coverage: coverage(
              eligibleTasks.filter((t) => t.logical_engine === engine),
              value.total_completed,
            ),
          },
        ];
      }),
    ),
  };
}

export function runAggregate(answers: Answers) {
  const { rows, tasks, config, unresolved } = answers;
  const organic = cohortMetrics(answers, policy.visibility.organic_cohorts, 'market_visibility');
  const comparison = cohortMetrics(answers, ['comparison'], 'comparison');
  const diagnostic: Aggregate & { cohort: string; coverage: ReturnType<typeof coverage> } = {
    ...aggregateRun(
      rows.filter((r) => r.cohort === 'brand_diagnostic'),
      config,
      unresolved,
    ),
    cohort: 'brand_diagnostic',
    coverage: coverage(
      tasks.filter((t) => t.cohort === 'brand_diagnostic'),
      rows.filter((r) => r.cohort === 'brand_diagnostic').length,
    ),
  };
  const all = cohortMetrics(answers, policy.visibility.all_cohorts, policy.visibility.all_cohort);
  const metrics = { ...organic, comparison, brand_diagnostic: diagnostic, all };
  const visibility = organic.per_prompt.length
    ? round(
        organic.per_prompt.reduce((sum, p) => sum + p.composite_score, 0) /
          organic.per_prompt.length,
        2,
      )
    : 0;
  return { metrics, visibility, organic, comparison, diagnostic };
}

type Segment = { topicId: string | null; topicName: string | null; persona: string | null };

type SegmentSnapshot = Pick<
  Selectable<AuditPromptSnapshots>,
  'id' | 'prompt_index' | 'topic_id' | 'topic_name' | 'persona'
>;

const topicOf = (snapshot: SegmentSnapshot) =>
  snapshot.topic_id !== null && snapshot.topic_name !== null ? snapshot.topic_id : null;

function runSegments(snapshots: readonly SegmentSnapshot[]): Segment[] {
  const segments = new Map<string, Segment>();
  const add = (segment: Segment) =>
    segments.set(JSON.stringify([segment.topicId, segment.persona]), segment);
  for (const snapshot of snapshots) {
    const topicId = topicOf(snapshot);
    const topic = { topicId, topicName: topicId === null ? null : snapshot.topic_name };
    if (topicId !== null) add({ ...topic, persona: null });
    if (snapshot.persona === null) continue;
    add({ topicId: null, topicName: null, persona: snapshot.persona });
    if (topicId !== null) add({ ...topic, persona: snapshot.persona });
  }
  return [...segments.values()];
}

const inSegment = (segment: Segment, snapshot: SegmentSnapshot | undefined) =>
  snapshot !== undefined &&
  (segment.topicId === null || topicOf(snapshot) === segment.topicId) &&
  (segment.persona === null || snapshot.persona === segment.persona);

export async function persistSegmentMetrics(
  db: Database,
  audit: Selectable<Audits>,
  input: Answers & {
    snapshots: SegmentSnapshot[];
    analyses: Pick<Selectable<ResponseAnalyses>, 'id' | 'prompt_index'>[];
    at: Date;
  },
): Promise<void> {
  if (audit.audit_scope !== 'brand') return;
  const segments = runSegments(input.snapshots);
  if (segments.length === 0) return;
  const byIndex = new Map(input.snapshots.map((s) => [s.prompt_index, s]));
  const byId = new Map(input.snapshots.map((s) => [s.id, s]));
  const values = segments.map((segment) => {
    const { metrics, visibility } = runAggregate({
      ...input,
      rows: input.rows.filter((row) => inSegment(segment, byIndex.get(row.prompt_index))),
      tasks: input.tasks.filter((task) => inSegment(segment, byId.get(task.prompt_snapshot_id))),
    });
    return {
      id: randomUUID(),
      workspace_id: audit.workspace_id,
      project_id: audit.project_id,
      audit_id: audit.id,
      topic_id: segment.topicId,
      topic_name: segment.topicName,
      persona: segment.persona,
      visibility_score: visibility,
      metrics: JSON.stringify(metrics),
      source_analysis_ids: JSON.stringify(
        input.analyses
          .filter((analysis) => inSegment(segment, byIndex.get(analysis.prompt_index)))
          .map((analysis) => analysis.id),
      ),
      analyzer_version: policy.audits.analysis.analyzer_version,
      created_at: input.at,
    };
  });
  await db.insertInto('audit_segment_metrics').values(values).execute();
}
