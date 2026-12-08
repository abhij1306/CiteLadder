import { z } from 'zod';
import { auditScheduleUpdateRequestSchema } from '@citeladder/contracts/audit-requests';
import { logicalEngineSchema } from '@citeladder/contracts/providers';
import { policy } from '../config.ts';
import { resolveSettingSpec, type SettingSource } from '../config/settings.ts';
import { marketIdList } from './inputs.ts';

const timezones = new Map(
  policy.audit_schedules.timezones.map((name) => [name.toLowerCase(), name]),
);

export function canonicalTimezone(value: string): string | null {
  const name = timezones.get(value.toLowerCase());
  if (!name) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return name;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

const timezone = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .transform((value, context) => {
    const canonical = canonicalTimezone(value);
    if (canonical !== null) return canonical;
    context.addIssue({ code: 'custom', message: 'timezone must be a valid IANA timezone' });
    return z.NEVER;
  });
const engines = z
  .array(logicalEngineSchema)
  .min(1)
  .refine(
    (items) =>
      new Set(items).size === items.length &&
      items.every((item) => policy.audit_schedules.selectable_engines.includes(item)),
    'engines must be unique supported logical engines',
  );
const contract = auditScheduleUpdateRequestSchema.shape;
const fields = {
  ...contract,
  interval_minutes: contract.interval_minutes.unwrap().max(2_147_483_647).nullable(),
  timezone,
  engines,
  market_ids: marketIdList,
  repetitions: z
    .int()
    .min(policy.audits.min_repetitions)
    .max(policy.audits.max_repetitions)
    .nullable(),
};

export function scheduleIntervalIssue(
  input: { cadence: string; interval_minutes: number | null },
  env: SettingSource = process.env,
): string | null {
  if (input.cadence !== 'every_n_minutes')
    return input.interval_minutes === null
      ? null
      : 'interval_minutes is only valid for every_n_minutes';
  const minimum = resolveSettingSpec(policy.audit_schedules.min_interval_minutes, env);
  return input.interval_minutes !== null && input.interval_minutes >= minimum
    ? null
    : 'every_n_minutes requires a configured-minimum interval or higher';
}

const scheduleObject = z.object({
  ...fields,
  audit_scope: fields.audit_scope.default('brand'),
  interval_minutes: fields.interval_minutes.default(null),
  timezone: fields.timezone.default(policy.audit_schedules.default_timezone),
  market_ids: fields.market_ids.default([null]),
  repetitions: fields.repetitions.default(null),
  benchmark_mode: fields.benchmark_mode.default(null),
  enabled: fields.enabled.default(true),
  next_run_at: fields.next_run_at.default(null),
});
const intervalCheck = (
  input: { cadence: string; interval_minutes: number | null },
  context: z.RefinementCtx,
) => {
  const message = scheduleIntervalIssue(input);
  if (message) context.addIssue({ code: 'custom', path: ['interval_minutes'], message });
};
export const scheduleCreate = scheduleObject.superRefine(intervalCheck);
export const probeScheduleCreate = scheduleObject
  .extend({ audit_scope: z.literal('probe') })
  .superRefine(intervalCheck);
export const rankScheduleCreate = scheduleObject
  .extend({ audit_scope: z.literal('rank') })
  .superRefine(intervalCheck);
export const scheduleUpdate = z.object(fields).partial();
export type ScheduleCreate =
  | z.output<typeof scheduleCreate>
  | z.output<typeof probeScheduleCreate>
  | z.output<typeof rankScheduleCreate>;
export type ScheduleUpdate = z.output<typeof scheduleUpdate>;
