import { randomUUID } from 'node:crypto';

import { sql } from 'kysely';

import { policy } from '../config.ts';
import { subjectXactLock } from '../db/advisory-lock.ts';
import type { Database } from '../db/database.ts';
import { isoDateText } from '../db/timestamps.ts';
import { payloadWindow, requireProject, type Executor } from '../queue/executor.ts';
import { addDays } from '../calendar-days.ts';
import { bucketStart, buildAiReferralsProjection, type ReferralFact } from './projection.ts';
import { compareText, textSpan } from '../text-order.ts';
import { isNonEmpty } from '../lists.ts';
import {
  inPartition,
  observesZero,
  partitionAnchor,
  partitionBatches,
  partitionEpoch,
  selectedPartitions,
  type SelectedPartition,
} from '../integrations/partitions.ts';
import { referralEvidence, referralExtras, replaceReferralLandings } from './landing.ts';
import { itemRevenue, replaceItemRevenue } from './item-revenue.ts';
import { insightsRefresh } from '../config/ai-traffic.ts';
import { enqueueCoalesced } from '../queue/enqueue.ts';
import { isRecord } from '../db/json.ts';

const { analytics, referrals } = policy;
const BATCH_SIZE = 1000;
const SOURCE_MEDIUM = referrals.datasets.source_medium_daily;

type RefreshWindow = { start: string; end: string; granularity: string; presetDays: number | null };

function refreshWindows(
  windowStart: string,
  windowEnd: string,
  anchor: string | null,
): RefreshWindow[] {
  const granularities = [...analytics.snapshot_granularities].sort(compareText);
  const windows: RefreshWindow[] = granularities.map((granularity) => ({
    start: windowStart,
    end: windowEnd,
    granularity,
    presetDays: null,
  }));
  if (anchor === null) return windows;
  for (const days of analytics.snapshot_window_days)
    for (const granularity of granularities)
      windows.push({
        start: addDays(anchor, -(days - 1)),
        end: anchor,
        granularity,
        presetDays: days,
      });
  return windows;
}

function sessionCount(metrics: unknown): number {
  const value = isRecord(metrics) ? metrics.sessions : undefined;
  if (typeof value === 'boolean') return Number(value);
  return typeof value === 'number' ? Math.trunc(value) : 0;
}

function factBatch(
  db: Database,
  scope: { workspaceId: string; projectId: string },
  page: Readonly<{
    partition: SelectedPartition;
    after: { id: string; dimension_key: string } | null;
  }>,
) {
  const { partition, after } = page;
  return db
    .selectFrom('integration_metric_rows as row')
    .leftJoin('referral_events as event', (join) =>
      join
        .onRef('event.source_metric_row_id', '=', 'row.id')
        .on('event.workspace_id', '=', scope.workspaceId)
        .on('event.project_id', '=', scope.projectId),
    )
    .leftJoin('referral_classifications as classification', (join) =>
      join
        .onRef('classification.referral_event_id', '=', 'event.id')
        .on('classification.workspace_id', '=', scope.workspaceId)
        .on('classification.project_id', '=', scope.projectId),
    )
    .select([
      'row.id',
      'row.property_ref',
      'row.provider',
      'row.dataset',
      'row.dimension_key',
      'row.metrics',
      'row.resync_seq',
      isoDateText(sql.ref('row.date')).as('date'),
      'classification.id as classification_id',
      'classification.is_ai_referral',
      'classification.ai_source',
    ])
    .where('row.workspace_id', '=', scope.workspaceId)
    .where('row.project_id', '=', scope.projectId)
    .where(inPartition(partition, after, 'row'))
    .orderBy('row.dimension_key')
    .orderBy('row.id')
    .limit(BATCH_SIZE)
    .execute();
}

export const refreshAiReferralsSnapshot: Executor = async (task, { db, checkCancelled }) => {
  const projectId = requireProject(task);
  const { windowStart, windowEnd } = payloadWindow(task);
  await db.transaction().execute(async (trx) => {
    await subjectXactLock(trx, `${task.workspace_id}:${projectId}:referrals`);
    const anchor = await partitionAnchor(trx, task.workspace_id, projectId, SOURCE_MEDIUM);
    const epoch = await partitionEpoch(trx, { workspaceId: task.workspace_id, projectId });
    const windows = refreshWindows(windowStart, windowEnd, anchor);
    if (!isNonEmpty(windows)) throw new Error('Expected at least one referral refresh window');
    const scope = { workspaceId: task.workspace_id, projectId, ...textSpan(windows) };

    const partitions = await selectedPartitions(trx, { ...scope, datasets: [SOURCE_MEDIUM] });
    const rows: Awaited<ReturnType<typeof factBatch>> = [];
    for await (const batch of partitionBatches(
      partitions,
      (partition, after) => factBatch(trx, scope, { partition, after }),
      BATCH_SIZE,
    )) {
      await checkCancelled('classification batch');
      rows.push(...batch.rows);
    }
    const facts = rows
      .sort((a, b) => compareText(a.id, b.id))
      .map((row): ReferralFact => ({
        classification_id: row.classification_id,
        is_ai_referral: row.classification_id === null ? null : Boolean(row.is_ai_referral),
        ai_source: row.ai_source ?? '',
        occurred_date: row.date,
        sessions: sessionCount(row.metrics),
        row_identity: [row.property_ref, row.provider, row.dataset, row.date, row.dimension_key],
        resync_seq: row.resync_seq,
      }));

    const evidence = await referralEvidence(trx, scope);
    const items = await itemRevenue(trx, scope, evidence.classifications);
    if ((await partitionEpoch(trx, scope)) !== epoch)
      throw new Error('Integration partitions changed during Referrals projection; retry');
    await replaceReferralLandings(trx, scope, referralExtras(evidence, scope.start, scope.end));
    await replaceItemRevenue(trx, scope, items);
    for (const window of windows) {
      const projection = buildAiReferralsProjection({
        facts,
        windowStart: window.start,
        windowEnd: window.end,
        granularity: window.granularity,
      });
      const inBucket = (day: string, point: string) =>
        day >= window.start &&
        day <= window.end &&
        bucketStart(day, window.granularity) === bucketStart(point, window.granularity);
      const pendingBuckets = new Set(
        facts
          .filter(
            (f) =>
              f.is_ai_referral === null &&
              f.occurred_date >= window.start &&
              f.occurred_date <= window.end,
          )
          .map((f) => bucketStart(f.occurred_date, window.granularity)),
      );
      const classificationPending = (point: string) =>
        pendingBuckets.has(bucketStart(point, window.granularity));
      const extras = referralExtras(evidence, window.start, window.end);
      const content = {
        preset_window_days: window.presetDays,
        metrics: JSON.stringify({
          ...projection.metrics,
          ...extras,
          landing: extras.landing.map(({ source_metric_row_ids, ...landing }) => ({
            ...landing,
            source_metric_row_count: source_metric_row_ids.length,
          })),
          ...Object.fromEntries(
            ['referral_volume', 'referral_share'].map((series) => [
              series,
              projection.metrics[series as 'referral_volume' | 'referral_share'].map((point) => {
                const days = evidence.quality[SOURCE_MEDIUM]!.filter((q) =>
                  inBucket(q.day, point.date),
                );
                const bad = !days.every(observesZero);
                let value = point.value;
                if (bad && value === 0) value = null;
                else if (
                  series === 'referral_volume' &&
                  value === null &&
                  !bad &&
                  !classificationPending(point.date)
                )
                  value = 0;
                return {
                  ...point,
                  value,
                };
              }),
            ]),
          ),
        }),
        source_classification_ids: JSON.stringify(projection.source_classification_ids),
        analyzer_version: analytics.ai_referral_analyzer_version,
        formula_version: analytics.ai_referral_formula_version,
      };
      await trx
        .insertInto('ai_referrals_snapshots')
        .values({
          id: randomUUID(),
          workspace_id: task.workspace_id,
          project_id: projectId,
          window_start: window.start,
          window_end: window.end,
          granularity: window.granularity,
          created_at: new Date(),
          ...content,
        })
        .onConflict((conflict) =>
          conflict
            .columns(['project_id', 'window_start', 'window_end', 'granularity'])
            .doUpdateSet(content),
        )
        .execute();
    }
    await enqueueCoalesced(trx, {
      ...insightsRefresh,
      workspaceId: task.workspace_id,
      projectId,
    });
  });
};
