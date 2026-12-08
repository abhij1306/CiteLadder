import { sql } from 'kysely';
import { z } from 'zod';

import { addDays, inclusiveDays } from '../calendar-days.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { isoDateText } from '../db/timestamps.ts';
import { WorkspaceScope } from '../db/workspace-scope.ts';
import type { DayQuality } from '../integrations/partitions.ts';

const p = policy.traffic;
const savedDays = z.array(
  z.object({
    day: z.string(),
    revision: z.number().nullable(),
    flags: z.array(z.string()),
    not_yet_reported: z.boolean(),
  }),
);

export async function persistedSearchPageQuality(
  db: Database,
  scope: Readonly<{ workspaceId: string; projectId: string }>,
  window: Readonly<{ start: string; end: string }>,
): Promise<DayQuality[]> {
  const row = await new WorkspaceScope(scope.workspaceId)
    .selectFrom(db, 'traffic_snapshots')
    .select([
      sql<unknown>`coverage->'analytics_quality'->${p.DATASET_GSC_PAGE_DAILY}::text`.as('days'),
      isoDateText(sql.ref('window_end')).as('end'),
    ])
    .where('project_id', '=', scope.projectId)
    .where('granularity', '=', p.TRAFFIC_DEFAULT_GRANULARITY)
    .where('window_start', '<=', sql<Date>`${window.start}::date`)
    .where('window_end', '>=', sql<Date>`${window.start}::date`)
    .orderBy('window_end', 'desc')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  const saved = new Map(savedDays.parse(row?.days ?? []).map((day) => [day.day, day]));
  return Array.from({ length: inclusiveDays(window.start, window.end) }, (_, index) => {
    const day = addDays(window.start, index);
    const known = saved.get(day);
    if (known) return known;
    if (row && day > row.end) return { day, revision: null, flags: [], not_yet_reported: true };
    return { day, revision: null, flags: ['unavailable'], not_yet_reported: false };
  });
}
