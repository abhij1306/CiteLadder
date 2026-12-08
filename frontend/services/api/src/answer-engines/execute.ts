import { retryAfterSeconds } from '@citeladder/contracts/retry-after';
import { z } from 'zod';
import { providerErrorCode, transientStatus } from '../models/http.ts';
import { approvedEndpoint } from '../providers/connections.ts';
import { openaiReasoning, providerPolicy, type ProviderSettings } from '../providers/config.ts';
import { answerRequestSchema, type Answer, type AnswerRequest } from './contracts.ts';
import { ProviderError } from '../providers/errors.ts';
import { parseAnswer } from './parse.ts';
import { executePerplexity, perplexityPayload } from './perplexity.ts';
import { grokPayload, parseGrok } from './grok.ts';
import { boundedJson } from '../providers/response.ts';
import { isOutOfCredit, mayBeOutOfCredit, OUT_OF_CREDIT_CODE } from '../providers/out-of-credit.ts';

async function failureBody(response: Response, settings: ProviderSettings, signal: AbortSignal) {
  if (mayBeOutOfCredit(response.status))
    return boundedJson(response, settings.maxResponseBytes, signal).catch(() => null);
  await response.body?.cancel();
  return null;
}

export function answerPayload(request: AnswerRequest): Record<string, unknown> {
  answerRequestSchema.parse(request);
  const catalog = providerPolicy.routes[request.logical_engine];
  if (
    catalog.transport_provider !== request.transport_provider ||
    catalog.transport_model !== request.transport_model
  )
    throw new ProviderError('invalid_route');
  if (request.transport_provider === 'openai') return openaiPayload(request);
  if (request.transport_provider === 'google') return googlePayload(request);
  if (request.transport_provider === 'xai') return grokPayload(request);
  if (request.transport_provider === 'dataforseo') return perplexityPayload(request);
  if (request.transport_provider === 'cloro') throw new ProviderError('invalid_route');
  return anthropicPayload(request);
}
function approximateLocation(request: AnswerRequest) {
  return request.country_code
    ? { user_location: { type: 'approximate', country: request.country_code } }
    : {};
}
function openaiPayload(request: AnswerRequest): Record<string, unknown> {
  return {
    model: request.transport_model,
    input: request.prompt,
    store: false,
    max_output_tokens: request.max_output_tokens,
    ...(request.system_instruction ? { instructions: request.system_instruction } : {}),
    ...openaiReasoning(request.reasoning_effort),
    ...(request.retrieval_enabled
      ? {
          tools: [{ type: 'web_search', ...approximateLocation(request) }],
          ...(request.openai_max_tool_calls > 0
            ? { max_tool_calls: request.openai_max_tool_calls }
            : {}),
          include: ['web_search_call.action.sources'],
        }
      : {}),
  };
}
function googlePayload(request: AnswerRequest): Record<string, unknown> {
  return {
    model: request.transport_model,
    input: request.prompt,
    store: false,
    ...(request.system_instruction ? { system_instruction: request.system_instruction } : {}),
    max_output_tokens: request.max_output_tokens,
    ...(['minimal', 'low'].includes(request.reasoning_effort)
      ? { generation_config: { thinking_level: request.reasoning_effort } }
      : {}),
    ...(request.retrieval_enabled ? { tools: [{ type: 'google_search' }] } : {}),
  };
}
function anthropicReasoning(request: AnswerRequest) {
  const effort = request.reasoning_effort;
  return {
    ...(request.anthropic_thinking ? { thinking: { type: request.anthropic_thinking } } : {}),
    ...(['low', 'medium', 'high'].includes(effort) ? { output_config: { effort } } : {}),
  };
}
function anthropicPayload(request: AnswerRequest): Record<string, unknown> {
  return {
    model: request.transport_model,
    max_tokens: request.max_output_tokens,
    messages: [{ role: 'user', content: request.prompt }],
    ...(request.system_instruction ? { system: request.system_instruction } : {}),
    ...anthropicReasoning(request),
    ...(request.retrieval_enabled
      ? {
          tools: [
            {
              type: 'web_search_20250305',
              name: 'web_search',
              ...approximateLocation(request),
              ...(request.anthropic_max_uses > 0 ? { max_uses: request.anthropic_max_uses } : {}),
            },
          ],
        }
      : {}),
  };
}
function authHeaders(
  provider: AnswerRequest['transport_provider'],
  secret: string,
  settings: ProviderSettings,
): Record<string, string> {
  if (provider === 'openai' || provider === 'xai') return { authorization: `Bearer ${secret}` };
  if (provider === 'google') return { 'x-goog-api-key': secret };
  return { 'x-api-key': secret, 'anthropic-version': settings.anthropicVersion };
}
function assertNoAnthropicSearchError(payload: unknown) {
  const parsed = z.object({ content: z.array(z.unknown()).optional() }).safeParse(payload);
  for (const block of parsed.data?.content ?? []) {
    const error = z
      .object({
        type: z.literal('web_search_tool_result'),
        content: z.object({
          type: z.literal('web_search_tool_result_error'),
          error_code: z.string(),
        }),
      })
      .safeParse(block).data;
    if (error?.content.error_code === 'too_many_requests')
      throw new ProviderError('rate_limit', true);
    if (error?.content.error_code === 'unavailable') throw new ProviderError('server_error', true);
  }
}

export async function executeAnswer(
  request: AnswerRequest,
  credential: { secret: string; base_url: string },
  settings: ProviderSettings,
  send: typeof fetch = globalThis.fetch,
  externalSignal?: AbortSignal,
) {
  const body = answerPayload(request);
  if (!credential.secret) throw new ProviderError('auth_failure');
  if (request.transport_provider === 'dataforseo') {
    const routed = await executePerplexity(request, credential, {
      settings,
      send,
      signal: externalSignal,
    });
    return finished(routed.answer, routed.payload, settings);
  }
  const url = approvedEndpoint(request.transport_provider, credential.base_url, settings);
  const headers = authHeaders(request.transport_provider, credential.secret, settings);
  const signal = AbortSignal.any([
    AbortSignal.timeout(request.timeout_seconds * 1000),
    ...(externalSignal ? [externalSignal] : []),
  ]);
  const started = performance.now();
  let response: Response;
  try {
    response = await send(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      redirect: 'error',
    });
  } catch {
    throw new ProviderError(signal.aborted ? 'timeout' : 'connection', true);
  }
  if (!response.ok) {
    if (isOutOfCredit(response.status, await failureBody(response, settings, signal)))
      throw new ProviderError(OUT_OF_CREDIT_CODE);
    throw new ProviderError(
      providerErrorCode(response.status),
      transientStatus(response.status),
      retryAfterSeconds(response.headers.get('retry-after')),
    );
  }
  let payload: unknown;
  try {
    payload = await boundedJson(response, settings.maxResponseBytes, signal);
  } catch {
    throw new ProviderError(signal.aborted ? 'timeout' : 'parse_error', signal.aborted);
  }
  if (request.transport_provider === 'anthropic') assertNoAnthropicSearchError(payload);
  const answer = parsedAnswer(payload, request, Math.round(performance.now() - started));
  return finished(answer, payload, settings);
}

function parsedAnswer(payload: unknown, request: AnswerRequest, latencyMs: number) {
  try {
    return request.transport_provider === 'xai'
      ? parseGrok(payload, request, latencyMs)
      : parseAnswer(payload, request, latencyMs);
  } catch {
    throw new ProviderError('parse_error');
  }
}

export function finished(answer: Answer, payload: unknown, settings: ProviderSettings) {
  return answered({
    ...answer,
    provider_metadata: {
      ...answer.provider_metadata,
      raw_body: rawBody(payload, settings.answerRawBodyMaxBytes),
    },
  });
}

function rawBody(payload: unknown, limitBytes: number) {
  const bytes = Buffer.byteLength(JSON.stringify(payload));
  return bytes > limitBytes
    ? { kind: 'over_bound' as const, bytes, limit_bytes: limitBytes }
    : { kind: 'stored' as const, bytes, body: payload };
}
const UNFINISHED = new Set<Answer['finish_reason']>(['error', 'cancelled', 'paused']);
function answered(answer: Answer): Answer {
  if (UNFINISHED.has(answer.finish_reason)) throw new ProviderError('answer_unfinished', true);
  if (answer.answer_text) return answer;
  if (answer.finish_reason === 'length') throw new ProviderError('truncated_before_answer', true);
  if (answer.finish_reason === 'content_filter') throw new ProviderError('content_filter');
  throw new ProviderError('empty_answer', true);
}
