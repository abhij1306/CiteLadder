import { retryAfterSeconds } from '@citeladder/contracts/retry-after';
import { z } from 'zod';
import { policy } from '../config.ts';
import { getLogger } from '../logging.ts';
import { providerErrorCode, freeCallRetryStatus, transientStatus } from '../models/http.ts';
import { round } from '../numbers.ts';
import { approvedEndpoint, basicAuthorization } from './connections.ts';
import type { ProviderSettings } from './config.ts';
import { ProviderError } from './errors.ts';
import {
  bodyFailure,
  boundedJson,
  ProviderResponseTooLargeError,
  discardBody,
} from './response.ts';

const logger = getLogger('providers.dataforseo');
const constants = policy.dataforseo.constants;
const taskSchema = z.looseObject({ status_code: z.number().int() });
const envelopeSchema = z.looseObject({
  status_code: z.number().int(),
  tasks: z.array(taskSchema).nullable().optional(),
});
type Envelope = z.infer<typeof envelopeSchema>;

type DataforseoTransport = {
  settings: ProviderSettings;
  timeoutSeconds: number;
  maxResponseBytes: number;
  send?: typeof fetch;
  signal?: AbortSignal;
};

export function envelopeStatusError(status: number): ProviderError {
  if (status === constants.status_unauthorized) return new ProviderError('auth_failure');
  if (constants.account_unavailable_status_codes.includes(status))
    return new ProviderError(constants.error_account_unavailable);
  if (constants.rate_limit_status_codes.includes(status))
    return new ProviderError('rate_limit', true);
  if (constants.server_error_status_codes.includes(status))
    return new ProviderError('server_error', constants.uncharged_status_codes.includes(status));
  return new ProviderError('client_error');
}

export class ChargedFailure extends ProviderError {
  readonly chargeMicrousd: number | null;
  constructor(body: unknown, { code, retryable }: Pick<ProviderError, 'code' | 'retryable'>) {
    super(code, retryable);
    this.chargeMicrousd = reportedCharge(body);
  }
}

export class EnvelopeRefusal extends ChargedFailure {
  constructor(body: { status_code: number }, lookup: boolean) {
    const { code, retryable } = envelopeStatusError(body.status_code);
    super(body, { code, retryable: retryable || (lookup && code === 'server_error') });
  }
}

export const acceptedStatus = (status: number) =>
  constants.accepted_submission_status_codes.includes(status);

export function reportedCost(value: unknown): number | null {
  if (typeof value === 'string' && !value.trim()) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const cost = Number(value);
  return Number.isFinite(cost) && cost >= 0 ? cost : null;
}

export function costMicrousd(value: unknown): number | null {
  const cost = reportedCost(value);
  if (cost === null) return null;
  const result = round(cost * policy.dataforseo.microusd_per_usd, 0);
  return Number.isSafeInteger(result) ? result : null;
}

const chargedReply = z.object({
  cost: z.unknown().optional(),
  tasks: z
    .array(z.object({ cost: z.unknown().optional() }))
    .nullish()
    .catch(null),
});
export function reportedCharge(body: unknown): number | null {
  const reply = chargedReply.safeParse(body).data;
  return costMicrousd(reply?.tasks?.[0]?.cost) ?? costMicrousd(reply?.cost);
}

const worthRereading = (error: unknown) =>
  !(error instanceof ProviderResponseTooLargeError || error instanceof z.ZodError);

function refusedCall({ status, headers }: Response, lookup: boolean) {
  return new ProviderError(
    providerErrorCode(status),
    lookup ? freeCallRetryStatus(status) : transientStatus(status),
    retryAfterSeconds(headers.get('retry-after')),
  );
}

function acceptedEnvelope(body: unknown, { path, lookup }: { path: string; lookup: boolean }) {
  const reply = z.looseObject({ status_code: z.number().int() }).parse(body);
  if (!acceptedStatus(reply.status_code)) {
    logger.warning('dataforseo_status_refused', { path, status_code: reply.status_code });
    throw new EnvelopeRefusal(reply, lookup);
  }
  const envelope = envelopeSchema.safeParse(body);
  if (!envelope.success) throw new ChargedFailure(body, { code: 'parse_error', retryable: false });
  return envelope.data;
}

export function dataforseoClient(
  credential: { secret: string; baseUrl: string },
  transport: DataforseoTransport,
) {
  let pair: { login: string; password: string };
  try {
    pair = z
      .object({ login: z.string().min(1), password: z.string().min(1) })
      .parse(JSON.parse(credential.secret));
  } catch {
    throw new ProviderError('auth_failure');
  }
  let base: string;
  try {
    base = approvedEndpoint('dataforseo', credential.baseUrl, transport.settings);
  } catch {
    throw new ProviderError('client_error');
  }
  const authorization = basicAuthorization(pair);
  const send = transport.send ?? globalThis.fetch;
  async function call(
    path: string,
    payload?: unknown,
    timeoutSeconds = transport.timeoutSeconds,
  ): Promise<Envelope> {
    const lookup = payload === undefined;
    const signal = AbortSignal.any([
      AbortSignal.timeout(timeoutSeconds * 1000),
      ...(transport.signal ? [transport.signal] : []),
    ]);
    let response: Response;
    try {
      response = await send(`${base}${path}`, {
        method: lookup ? 'GET' : 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        signal,
        redirect: 'error',
        ...(lookup ? {} : { body: JSON.stringify(payload) }),
      });
    } catch {
      throw new ProviderError(signal.aborted ? 'timeout' : 'connection', true);
    }
    if (!response.ok) {
      discardBody(response);
      throw refusedCall(response, lookup);
    }
    try {
      const body = await boundedJson(response, transport.maxResponseBytes, signal);
      return acceptedEnvelope(body, { path, lookup });
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(
        bodyFailure(error, signal),
        signal.aborted || (lookup && worthRereading(error)),
      );
    }
  }
  return { call };
}
export type DataforseoClient = ReturnType<typeof dataforseoClient>;
