import type { Database } from '../db/database.ts';
import { compareText } from '../text-order.ts';
import { selectedRun } from './dashboard.ts';
import { cohortMetrics, metricCount, metricObject, rankingRows } from './metrics.ts';
import type { RunScope } from './runs.ts';

export async function engineRankings(
  db: Database,
  scope: RunScope,
  query: Readonly<{ auditId: string; logicalEngine: string | null; cohort: string }>,
) {
  const run = await selectedRun(db, scope, query.auditId);
  const engines = metricObject(cohortMetrics(run.metrics, query.cohort).per_engine);
  return Object.entries(engines)
    .filter(([engine]) => query.logicalEngine === null || engine === query.logicalEngine)
    .sort(([left], [right]) => compareText(left, right))
    .map(([engine, stored]) => {
      const metrics = metricObject(stored);
      const answers = metricCount(metrics.total_completed);
      return {
        logical_engine: engine,
        answers,
        brands: rankingRows(metrics).map((row) => ({
          name: row.name,
          is_brand: row.is_brand,
          named_answers: row.mention_count,
          mention_rate: row.mention_rate,
          cited_answers:
            row.citation_rate === null ? null : Math.round(row.citation_rate * answers),
          citation_rate: row.citation_rate,
        })),
      };
    });
}
