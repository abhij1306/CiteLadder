import { z } from 'zod';

export const ALERT_RULE_KINDS = [
  'visibility_drop',
  'share_of_voice_drop',
  'new_competitor',
  'sentiment_shift',
  'contradicted_fact',
  'new_objection',
  'crawler_errors',
  'log_source_stalled',
  'run_failed',
  'crawl_failed',
] as const;
const alertRuleKindSchema = z.enum(ALERT_RULE_KINDS);
export type AlertRuleKind = z.infer<typeof alertRuleKindSchema>;

export const ALERT_THRESHOLD_MAX = 100;
export const ALERT_WEBHOOK_URL_MAX_CHARS = 512;
export const ALERT_RECIPIENTS_MAX = 50;

const thresholdSchema = z.number().min(0).max(ALERT_THRESHOLD_MAX);

const alertRuleSchema = z.object({
  kind: alertRuleKindSchema,
  enabled: z.boolean(),
  threshold: thresholdSchema.nullable(),
  default_enabled: z.boolean(),
  default_threshold: thresholdSchema.nullable(),
});

const alertMemberSchema = z.object({
  user_id: z.uuid(),
  email: z.string(),
  selected: z.boolean(),
});

export const alertSettingsSchema = z.object({
  rules: z.array(alertRuleSchema),
  members: z.array(alertMemberSchema),
  slack: z.object({ webhook_set: z.boolean(), selected: z.boolean() }),
});
export type AlertSettings = z.infer<typeof alertSettingsSchema>;

export const alertSettingsRequestSchema = z.object({
  rules: z
    .array(
      z.object({
        kind: alertRuleKindSchema,
        enabled: z.boolean(),
        threshold: thresholdSchema.nullable(),
      }),
    )
    .max(ALERT_RULE_KINDS.length),
  recipient_user_ids: z.array(z.uuid()).max(ALERT_RECIPIENTS_MAX),
  slack: z.boolean(),
});
export type AlertSettingsRequest = z.infer<typeof alertSettingsRequestSchema>;

export const alertWebhookRequestSchema = z.object({
  url: z.string().trim().min(1).max(ALERT_WEBHOOK_URL_MAX_CHARS),
});

export const alertWebhookSchema = z.object({ webhook_set: z.boolean() });
