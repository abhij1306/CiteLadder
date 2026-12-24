import { z } from 'zod';
import { policy } from '../config.ts';
import { normalizeDomain as domain } from '../analysis/domains.ts';
import { onlyOf } from '../lists.ts';
import type { ProviderSettings } from '../providers/config.ts';
import {
  costMicrousd,
  dataforseoClient,
  ChargedFailure,
  envelopeStatusError,
  reportedCharge,
} from '../providers/dataforseo.ts';
import { ProviderError } from '../providers/errors.ts';
import { emptyUsage } from '../search-surfaces/payload.ts';
import { UnusableAnswer } from './unusable-answer.ts';
import type { Answer, AnswerRequest, Citation, RetrievedSource, SearchEvent } from './contracts.ts';

const responses = policy.dataforseo.llm_responses;
const count = z.number().int().nonnegative().nullish();
const linkSchema = z.object({ url: z.string().nullish(), title: z.string().nullish() });
const sectionSchema = z.object({
  type: z.string().nullish(),
  text: z.string().nullish(),
  annotations: z.array(linkSchema).nullish(),
});
const resultSchema = z.object({
  model_name: z.string().nullish(),
  input_tokens: count,
  output_tokens: count,
  reasoning_tokens: count,
  web_search: z.boolean().nullish(),
  items: z
    .array(z.object({ type: z.string().nullish(), sections: z.array(sectionSchema).nullish() }))
    .nullish(),
  fan_out_queries: z.array(z.string()).nullish(),
  search_results: z.array(linkSchema).nullish(),
});
const envelopeSchema = z.object({
  tasks: z
    .array(
      z.object({
        id: z.string().nullish(),
        status_code: z.number().int(),
        cost: z.unknown().optional(),
        result: z.array(resultSchema).nullish(),
      }),
    )
    .nullish(),
});
type ResponseResult = z.infer<typeof resultSchema>;

function responsePath(engine: string) {
  const paths: Record<string, string | undefined> = responses.paths;
  const path = paths[engine];
  if (!path) throw new ProviderError('invalid_route');
  return path;
}

export function perplexityPayload(request: AnswerRequest): Record<string, unknown> {
  const prompt = request.prompt.trim();
  if (Array.from(prompt).length > responses.user_prompt_max_chars)
    throw new ProviderError('keyword_too_long');
  return {
    user_prompt: prompt,
    model_name: request.transport_model,
    max_output_tokens: Math.min(request.max_output_tokens, responses.max_output_tokens),
    ...(request.country_code
      ? { web_search_country_iso_code: request.country_code.toUpperCase() }
      : {}),
  };
}

const CITATION_MARKER = /(?<![ \t])[ \t]*\[(?:(\d+)|cite\b[^\]]*)\]/giu;
function withResolvedMarkers(text: string, citationCount: number) {
  return text
    .replace(CITATION_MARKER, (marker, ordinal: string | undefined) => {
      const index = Number(ordinal);
      return ordinal && index >= 1 && index <= citationCount ? marker : '';
    })
    .trim();
}

function citationsOf(sections: z.infer<typeof sectionSchema>[]): Citation[] {
  return sections
    .flatMap((section) => section.annotations ?? [])
    .flatMap((link) =>
      link.url?.trim() ? [{ url: link.url.trim(), title: link.title ?? '' }] : [],
    )
    .map((link, ordinal) => ({
      ordinal,
      url: link.url,
      title: link.title.trim(),
      domain: domain(link.url),
      start_index: null,
      end_index: null,
      cited_text: '',
    }));
}

function retrievedOf(results: ResponseResult['search_results']): RetrievedSource[] | null {
  if (!results) return null;
  const seen = new Set<string>();
  const sources: RetrievedSource[] = [];
  for (const result of results) {
    const url = result.url?.trim() ?? '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
    sources.push({
      ordinal: sources.length,
      url,
      title: result.title?.trim() ?? '',
      domain: domain(url),
    });
  }
  return sources;
}

function fanOutEvents(queries: ResponseResult['fan_out_queries']): SearchEvent[] {
  return (queries ?? [])
    .map((query) => query.trim())
    .filter(Boolean)
    .map((query, index) => ({
      sequence: index,
      query,
      call_id: '',
      call_sequence: 0,
      query_sequence: index,
    }));
}

function searchCount(webSearch: boolean | null | undefined) {
  if (webSearch === true) return 1;
  return webSearch === false ? 0 : null;
}

function textSectionsOf(result: ResponseResult) {
  return (result.items ?? [])
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.sections ?? [])
    .filter((section) => section.type === 'text');
}

function usageOf(result: ResponseResult, cost: unknown) {
  const input = result.input_tokens ?? null;
  const output = result.output_tokens ?? null;
  const reasoning = result.reasoning_tokens ?? null;
  return {
    uncached_input_tokens: input,
    cached_input_tokens: null,
    output_tokens: output,
    reasoning_tokens: reasoning,
    total_tokens: input !== null && output !== null ? input + output + (reasoning ?? 0) : null,
    web_search_requests: searchCount(result.web_search),
    provider_cost_microusd: costMicrousd(cost),
  };
}

function okTask(payload: unknown) {
  const envelope = envelopeSchema.safeParse(payload);
  const task = envelope.success ? onlyOf(envelope.data.tasks ?? []) : undefined;
  if (!task) throw new ProviderError('parse_error');
  if (task.status_code !== policy.dataforseo.constants.status_ok)
    throw envelopeStatusError(task.status_code);
  const result = onlyOf(task.result ?? []);
  if (!result) throw new ProviderError('parse_error');
  return { task, result };
}

function parsePerplexity(payload: unknown, request: AnswerRequest, latencyMs: number): Answer {
  const { task, result } = okTask(payload);
  const sections = textSectionsOf(result);
  const citations = citationsOf(sections);
  const answerText = withResolvedMarkers(
    sections
      .map((section) => section.text?.trim() ?? '')
      .filter(Boolean)
      .join('\n\n'),
    citations.length,
  );
  const searchEvents = fanOutEvents(result.fan_out_queries);
  const usage = usageOf(result, task.cost);
  const model = result.model_name?.trim() || request.transport_model;
  const queryTextAvailable = searchEvents.length > 0;
  return {
    logical_engine: request.logical_engine,
    transport_provider: request.transport_provider,
    transport_model: request.transport_model,
    answer_text: answerText,
    search_used: result.web_search === true || citations.length > 0,
    search_events: searchEvents,
    citations,
    retrieved_sources: retrievedOf(result.search_results),
    finish_reason: 'unknown',
    raw_finish_reason: '',
    normalized_usage: usage,
    latency_ms: latencyMs,
    provider_metadata: {
      id: task.id ?? '',
      model,
      status: String(task.status_code),
      raw_finish_reason: '',
      usage,
      search_events: searchEvents,
      query_text_available: queryTextAvailable,
      citations,
    },
  };
}

function chargedFailure(error: unknown, chargeMicrousd: number | null, latencyMs: number) {
  if (!(error instanceof ProviderError) || chargeMicrousd === null) return error;
  return new UnusableAnswer(
    {
      normalized_usage: { ...emptyUsage, provider_cost_microusd: chargeMicrousd },
      latency_ms: latencyMs,
    },
    {
      code: error.code,
      retryable: error.retryable && chargeMicrousd === 0,
      retryAfterSeconds: error.retryAfterSeconds,
    },
  );
}

export async function executePerplexity(
  request: AnswerRequest,
  credential: { secret: string; base_url: string },
  transport: { settings: ProviderSettings; send: typeof fetch; signal?: AbortSignal },
) {
  const task = perplexityPayload(request);
  const client = dataforseoClient(
    { secret: credential.secret, baseUrl: credential.base_url },
    {
      settings: transport.settings,
      timeoutSeconds: request.timeout_seconds,
      maxResponseBytes: transport.settings.maxResponseBytes,
      send: transport.send,
      ...(transport.signal ? { signal: transport.signal } : {}),
    },
  );
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const payload = await client
    .call(responsePath(request.logical_engine), [task])
    .catch((error: unknown) => {
      const charge = error instanceof ChargedFailure ? error.chargeMicrousd : null;
      throw chargedFailure(error, charge, elapsed());
    });
  try {
    return { payload, answer: parsePerplexity(payload, request, elapsed()) };
  } catch (error) {
    throw chargedFailure(error, reportedCharge(payload), elapsed());
  }
}
