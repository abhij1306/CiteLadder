import { policy } from '../config.ts';
import { ChargedFailure } from '../providers/dataforseo.ts';
import type { ProviderError } from '../providers/errors.ts';
import type { CallState as Call, RunState as Run } from './acquisition-reads.ts';
import { si, usdUnits } from './requests.ts';

const REFUSED_CODES = new Set([
  'auth_failure',
  policy.dataforseo.constants.error_account_unavailable,
]);
export function failureStates(error: ProviderError, ordinal: number) {
  const uncertain = ['connection', 'timeout'].includes(error.code),
    rateLimited = error.code === 'rate_limit',
    retry = rateLimited && ordinal <= si.rate_limit_retries;
  let attempt = 'failed';
  if (uncertain) attempt = 'uncertain';
  else if (rateLimited) attempt = 'rate_limited';
  let callStatus = 'failed';
  if (retry) callStatus = 'intent';
  else if (uncertain) callStatus = 'uncertain';
  const refused = REFUSED_CODES.has(error.code);
  return { uncertain, retry, refused, attempt, callStatus };
}
export const retryAt = (error: ProviderError, at: Date) =>
  new Date(
    at.getTime() +
      Math.min(
        si.rate_limit_max_wait_seconds,
        Math.max(0, error.retryAfterSeconds ?? si.rate_limit_default_wait_seconds),
      ) *
        1000,
  );
export const money = usdUnits;
const amount = (value: number) => (value / 1e8).toFixed(8);

export function costUpdate(run: Run, call: Call, at: Date) {
  const totalCost = money(run.provider_reported_cost_usd) + money(call.provider_reported_cost_usd);
  const missingCost = call.provider_reported_cost_usd === null,
    over = totalCost > money(run.estimated_cost_usd);
  let status = 'running';
  let errorCode = run.error_code;
  if (missingCost) {
    status = 'uncertain';
    errorCode = 'provider_cost_unavailable';
  } else if (over) {
    status = 'partial';
    errorCode = 'cost_ceiling_exceeded';
  }
  const update = {
    provider_reported_cost_usd: missingCost ? run.provider_reported_cost_usd : amount(totalCost),
    uncertain_calls: run.uncertain_calls + (missingCost ? 1 : 0),
    status,
    error_code: errorCode,
    completed_at: missingCost || over ? at : null,
    updated_at: at,
  };
  return { update, missingCost, stopped: missingCost || over };
}
export function rejectedCost(run: Run, call: Call, at: Date) {
  const missingCost = call.provider_reported_cost_usd === null;
  const update = {
    provider_reported_cost_usd: missingCost
      ? run.provider_reported_cost_usd
      : amount(money(run.provider_reported_cost_usd) + money(call.provider_reported_cost_usd)),
    ...(missingCost
      ? {
          status: 'uncertain',
          uncertain_calls: run.uncertain_calls + 1,
          error_code: 'provider_cost_unavailable',
          completed_at: at,
        }
      : {}),
    updated_at: at,
  };
  return { missingCost, update };
}
export function failedCost(run: Run, error: ProviderError) {
  if (!(error instanceof ChargedFailure) || error.chargeMicrousd === null) return null;
  const charge = error.chargeMicrousd * 100;
  return { call: amount(charge), run: amount(money(run.provider_reported_cost_usd) + charge) };
}
export const stoppedRun = (run: Run, code: string, at: Date) => ({
  status: run.completed_calls ? 'partial' : 'failed',
  error_code: code,
  completed_at: at,
  updated_at: at,
});
export const uncertainRun = (run: Run, at: Date) => ({
  status: 'uncertain',
  uncertain_calls: run.uncertain_calls + 1,
  completed_at: at,
  updated_at: at,
});
