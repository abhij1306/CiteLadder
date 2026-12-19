import { budget, spendBudgetState, type Budget } from '../abuse/usage.ts';
import type { Database } from '../db/database.ts';
import { ApiError } from '../errors.ts';

const WINDOWS = {
  key: budget('public_api_key'),
  workspace: budget('public_api_workspace'),
} as const satisfies Record<string, Budget>;

export const RATE_LIMIT_POLICY = Object.entries(WINDOWS)
  .map(([name, { limit, windowSeconds }]) => `"${name}";q=${limit};w=${windowSeconds}`)
  .join(', ');

async function spend(db: Database, name: keyof typeof WINDOWS, subject: string): Promise<string> {
  try {
    const state = await spendBudgetState(db, WINDOWS[name], subject);
    return `"${name}";r=${state.remaining};t=${state.resetSeconds}`;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 429) throw error;
    throw new ApiError(429, error.message, {
      code: error.code,
      headers: {
        ...error.headers,
        'RateLimit-Policy': RATE_LIMIT_POLICY,
        RateLimit: `"${name}";r=0;t=${error.headers?.['retry-after'] ?? 1}`,
      },
    });
  }
}

export async function spendRateLimits(
  db: Database,
  key: { id: string; workspace_id: string },
): Promise<Record<string, string>> {
  const keyWindow = await spend(db, 'key', key.id);
  const workspaceWindow = await spend(db, 'workspace', key.workspace_id);
  return { 'RateLimit-Policy': RATE_LIMIT_POLICY, RateLimit: `${keyWindow}, ${workspaceWindow}` };
}
