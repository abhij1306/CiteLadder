import { retryAfterSeconds } from '@citeladder/contracts/retry-after';
import { z } from 'zod';
import { abortCode, callDeadline, providerErrorCode, freeCallRetryStatus } from '../models/http.ts';
import { approvedEndpoint } from '../providers/connections.ts';
import { providerPolicy, type ProviderSettings } from '../providers/config.ts';
import { ProviderError } from '../providers/errors.ts';
import { isOutOfCredit, OUT_OF_CREDIT_CODE } from '../providers/out-of-credit.ts';
import { bodyFailure, boundedJson, ProviderResponseTooLargeError } from '../providers/response.ts';
import type { cloroTask } from './cloro.ts';

const cloro = providerPolicy.cloro;
const taskFailureCodes = new Map(Object.entries(cloro.task_failure_codes));

const taskSchema = z.object({
  task: z.object({
    id: z.string().min(1),
    status: z.enum(['QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED']),
    latencyMs: z.number().nullish(),
  }),
  credits: z.object({ creditsCharged: z.number().nullish() }).nullish(),
  response: z.unknown().optional(),
});
const errorSchema = z.object({
  error: z.object({
    code: z.string().catch(''),
    details: z
      .object({ taskId: z.string().min(1).optional() })
      .nullish()
      .catch(null),
  }),
});

export type CloroTaskState = z.infer<typeof taskSchema>;
type Reply = { status: number; headers: Headers; body: unknown };
const succeeded = (reply: Reply) => reply.status >= 200 && reply.status < 300;

function replyError(reply: Reply) {
  if (isOutOfCredit(reply.status, reply.body)) return new ProviderError(OUT_OF_CREDIT_CODE);
  return new ProviderError(
    providerErrorCode(reply.status),
    freeCallRetryStatus(reply.status),
    retryAfterSeconds(reply.headers.get('retry-after')),
  );
}

export function failedTaskError(response: unknown) {
  const code = errorSchema.safeParse(response).data?.error.code;
  if (code === cloro.out_of_credit_task_code) return new ProviderError(OUT_OF_CREDIT_CODE);
  return new ProviderError(taskFailureCodes.get(code ?? '') ?? 'server_error');
}

export function createCloroClient(
  credential: { secret: string; base_url: string },
  settings: ProviderSettings,
  options: { send: typeof fetch; signal?: AbortSignal },
) {
  if (!credential.secret) throw new ProviderError('auth_failure');
  const base = approvedEndpoint('cloro', credential.base_url, settings);
  async function call(path: string, init: { method: 'GET' | 'POST'; body?: string }) {
    const signal = callDeadline(settings.timeoutSeconds, options.signal);
    let response: Response;
    try {
      response = await options.send(`${base}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${credential.secret}`,
          'content-type': 'application/json',
        },
        signal,
        redirect: 'error',
      });
    } catch {
      throw new ProviderError(abortCode(signal), true);
    }
    let body: unknown = null;
    try {
      body = await boundedJson(response, settings.maxResponseBytes, signal);
    } catch (error) {
      if (response.ok)
        throw new ProviderError(
          bodyFailure(error, signal),
          !(error instanceof ProviderResponseTooLargeError),
        );
    }
    return { status: response.status, headers: response.headers, body };
  }
  function state(reply: Reply) {
    const parsed = taskSchema.safeParse(reply.body);
    if (!parsed.success) throw new ProviderError('parse_error', true);
    return parsed.data;
  }
  return {
    async submit(task: ReturnType<typeof cloroTask>) {
      const reply = await call(cloro.task_path, { method: 'POST', body: JSON.stringify(task) });
      const existing =
        reply.status === 409 ? errorSchema.safeParse(reply.body).data?.error.details?.taskId : null;
      if (existing) return existing;
      if (reply.status === 409) throw new ProviderError('parse_error', true);
      if (!succeeded(reply)) throw replyError(reply);
      return state(reply).task.id;
    },
    async retrieve(taskId: string) {
      const reply = await call(`${cloro.task_path}/${encodeURIComponent(taskId)}`, {
        method: 'GET',
      });
      if (reply.status === 404) throw new ProviderError(cloro.task_missing_code);
      if (!succeeded(reply)) throw replyError(reply);
      return state(reply);
    },
  };
}
