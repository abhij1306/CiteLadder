import type { AnalyticsKinds } from '../queue/executor.ts';
import { alertDelivery } from './delivery.ts';
import { alertEvaluation } from './evaluation.ts';

export const alertKinds = {
  alert_evaluation: { run: alertEvaluation },
  alert_delivery: { run: alertDelivery() },
} as const satisfies AnalyticsKinds;
