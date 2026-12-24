import {
  demandClassificationOverrideRequestSchema,
  demandRecomputeRequestSchema,
  demandSignalSchema,
  demandSnapshotSchema,
} from '@citeladder/contracts/demand';
import { z } from 'zod';

const json = z.record(z.string(), z.unknown());
const datetime = z.iso.datetime({ offset: true });
export const demandSnapshot = demandSnapshotSchema.extend({
  window_start: z.iso.date(),
  window_end: z.iso.date(),
  created_at: datetime,
  signals: z.array(
    demandSignalSchema.extend({
      created_at: datetime,
      action_id: z.uuid().nullable().default(null),
    }),
  ),
});
const recomputeDates = demandRecomputeRequestSchema;
export const recomputeBody = recomputeDates.refine((r) => r.window_end >= r.window_start, {
  path: ['window_end'],
  message: 'window_end must not be before window_start',
  when: (payload) => recomputeDates.safeParse(payload.value).success,
});
export const overrideBody = demandClassificationOverrideRequestSchema;
export const resolutionCandidates = z.array(json);
export const resolutionOutcome = z.enum(['exact', 'resolved', 'ambiguous', 'unresolved']);
export const queryEvidenceState = z.enum(['available', 'observed_zero', 'unavailable']);
