import type { normalizedUsage } from '../answer-engines/contracts.ts';
import { record } from '../db/json.ts';
import { projectCost, rateCard, type RouteIdentity } from './costs.ts';

export type AttemptUsage = ReturnType<typeof normalizedUsage> | { provider_cost_microusd: number };

export function submissionUsage(providerMetadata: unknown): AttemptUsage | null {
  const charge = record(providerMetadata).provider_submission_cost_microusd;
  return typeof charge === 'number' ? { provider_cost_microusd: charge } : null;
}

export function attemptCost(route: RouteIdentity, usage: AttemptUsage) {
  const pricing = rateCard(route);
  if (!pricing) return null;
  const cost = projectCost(usage, pricing);
  return cost.provider_reported_cost_microusd ?? cost.projected_total_cost_microusd;
}
