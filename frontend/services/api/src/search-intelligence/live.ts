import { createHash } from 'node:crypto';
import { ProviderError } from '../providers/errors.ts';
import { providerSettings } from '../providers/config.ts';
import {
  ChargedFailure,
  dataforseoClient,
  envelopeStatusError,
  reportedCost,
  type DataforseoClient,
} from '../providers/dataforseo.ts';
import { policy } from '../config.ts';
import type { SettingSource } from '../config/settings.ts';
import { si } from './requests.ts';
import { canonicalJson } from '../canonical-json.ts';
import { record } from '../db/json.ts';

export type ResearchResponse = {
  body: Record<string, unknown>;
  hash: string;
  taskId: string;
  cost: string | null;
};
type LiveInput = {
  secret: string;
  endpoint: string;
  baseUrl: string;
};
type LiveOptions = {
  send?: typeof fetch;
  signal?: AbortSignal;
};
export type LiveTarget = { endpoint: string; credential: { secret: string; baseUrl: string } };

export function resolveLive(input: LiveInput, env?: SettingSource): LiveTarget {
  if (
    ![...Object.values(si.endpoints), ...Object.values(si.broad_endpoints)].includes(input.endpoint)
  )
    throw new ProviderError('client_error');
  const credential = { secret: input.secret, baseUrl: input.baseUrl };
  liveClient(credential, providerSettings(env));
  return { endpoint: input.endpoint, credential };
}

function liveClient(
  credential: LiveTarget['credential'],
  settings: ReturnType<typeof providerSettings>,
  options: LiveOptions = {},
): DataforseoClient {
  return dataforseoClient(credential, {
    settings,
    timeoutSeconds: si.provider_timeout_seconds,
    maxResponseBytes: si.provider_max_response_bytes,
    ...options,
  });
}

export async function sendLive(
  target: LiveTarget,
  payload: Record<string, unknown>,
  options: LiveOptions & { env?: SettingSource } = {},
): Promise<ResearchResponse> {
  const { env, ...transport } = options;
  const client = liveClient(target.credential, providerSettings(env), transport);
  return receipt(record(await client.call(target.endpoint, [payload])));
}

const unreadable = { code: 'parse_error', retryable: false };

function receipt(body: Record<string, unknown>): ResearchResponse {
  const { status_ok: ok } = policy.dataforseo.constants;
  const tasks = body.tasks;
  if (body.status_code !== ok || !Array.isArray(tasks) || tasks.length !== 1)
    throw new ChargedFailure(body, unreadable);
  const task = record(tasks[0]);
  if (task.status_code !== ok)
    throw new ChargedFailure(
      body,
      typeof task.status_code === 'number' ? envelopeStatusError(task.status_code) : unreadable,
    );
  const utf8Canonical = canonicalJson(body, false);
  const cost = reportedCost(task.cost) ?? reportedCost(body.cost);
  return {
    body,
    hash: createHash('sha256').update(utf8Canonical).digest('hex'),
    taskId: typeof task.id === 'string' ? task.id.slice(0, 255) : '',
    cost: cost === null ? null : String(cost),
  };
}
