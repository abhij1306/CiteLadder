import { ALERT_RULE_KINDS, ALERT_THRESHOLD_MAX } from '@citeladder/contracts/alerts';
import { z } from 'zod';
import value from './alerts.json' with { type: 'json' };
import { ConfigError } from './config-error.ts';

const positive = z.int().positive();
const rule = z.strictObject({
  title: z.string().trim().min(1).max(80),
  link: z.string().regex(/^\/[a-z-]+$/u),
  enabled: z.boolean(),
  threshold: z.number().min(0).max(ALERT_THRESHOLD_MAX).nullable(),
});

const schema = z.strictObject({
  evaluation_task_kind: z.literal('alert_evaluation'),
  delivery_task_kind: z.literal('alert_delivery'),
  task_max_attempts: positive,
  perception_settle_seconds: positive,
  crawl_logs_settle_seconds: positive,
  sentiment_min_assessed: positive,
  crawler_errors_min_requests: positive,
  crawler_error_status_from: z.int().min(400).max(599),
  max_names_listed: positive,
  error_max_chars: positive,
  name_max_chars: positive,
  slack: z.strictObject({
    origin: z.url({ protocol: /^https$/u }),
    path_prefix: z.string().startsWith('/'),
    timeout_ms: positive,
  }),
  rules: z.record(z.enum(ALERT_RULE_KINDS), rule),
});

function loadAlerts(input: unknown) {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new ConfigError('Invalid alert configuration: ' + result.error.message);
  return result.data;
}

export const alerts = loadAlerts(value);
