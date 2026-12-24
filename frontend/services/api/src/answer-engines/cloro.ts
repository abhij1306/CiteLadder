import { z } from 'zod';
import { linkDomain } from '../analysis/domains.ts';
import { providerPolicy } from '../providers/config.ts';
import { normalizeCloroMarkdown } from './cloro-markdown.ts';
import { ProviderError } from '../providers/errors.ts';
import type { Answer, AnswerRequest, Citation, RetrievedSource, SearchEvent } from './contracts.ts';

const cloro = providerPolicy.cloro;
type Endpoint = (typeof cloro.engines)[keyof typeof cloro.engines];
const endpoints: Record<string, Endpoint | undefined> = cloro.engines;

function cloroEndpoint(engine: string): Endpoint {
  const endpoint = endpoints[engine];
  if (!endpoint) throw new ProviderError('invalid_route');
  return endpoint;
}

export function cloroTask(request: AnswerRequest, idempotencyKey: string) {
  const endpoint = cloroEndpoint(request.logical_engine);
  const prompt = request.prompt.trim();
  if (Array.from(prompt).length > cloro.prompt_max_chars)
    throw new ProviderError('keyword_too_long');
  return {
    taskType: endpoint.task_type,
    idempotencyKey,
    deliverWithinMinutes: cloro.deliver_within_minutes,
    payload: {
      [endpoint.query_field]: prompt,
      country: (request.country_code.trim() || cloro.default_country).toUpperCase(),
      ...endpoint.options,
      include: endpoint.include,
    },
  };
}

const linkSchema = z.object({ url: z.string().nullish(), label: z.string().nullish() });
const answerSchema = z.object({
  text: z.string().nullish(),
  markdown: z.string().nullish(),
  model: z.string().nullish(),
  sources: z.array(linkSchema).nullish(),
  searchedPages: z.array(linkSchema).nullish(),
  citationPills: z.array(linkSchema).nullish(),
  searchQueries: z.array(z.unknown()).nullish(),
});
type Link = z.infer<typeof linkSchema>;

function linksOf(links: readonly Link[]) {
  return links.flatMap((link) => {
    const url = link.url?.trim() ?? '';
    return url
      ? [{ url, title: link.label?.trim() ?? '', domain: linkDomain({ url, domain: '' }) }]
      : [];
  });
}

function citationsOf(answer: z.infer<typeof answerSchema>): Citation[] {
  const pills = linksOf(answer.citationPills ?? []);
  return (pills.length ? pills : linksOf(answer.sources ?? [])).map((link, ordinal) => ({
    ordinal,
    ...link,
    start_index: null,
    end_index: null,
    cited_text: '',
  }));
}

function retrievedOf(sources: Link[] | null | undefined): RetrievedSource[] | null {
  if (!sources) return null;
  const unique = new Map(linksOf(sources).map((link) => [link.url, link] as const));
  return [...unique.values()].map((link, ordinal) => ({ ordinal, ...link }));
}

function searchEventsOf(queries: readonly unknown[] | null | undefined): SearchEvent[] {
  return (queries ?? [])
    .flatMap((query) => (typeof query === 'string' && query.trim() ? [query.trim()] : []))
    .map((query, index) => ({
      sequence: index,
      query,
      call_id: '',
      call_sequence: 0,
      query_sequence: index,
    }));
}

function answerOf(result: unknown, engine: string) {
  const section = z.record(z.string(), z.unknown()).safeParse(result);
  if (!section.success) throw new ProviderError('parse_error');
  const field = cloroEndpoint(engine).answer_field;
  const body = field ? section.data[field] : section.data;
  if (field && body == null) throw new ProviderError(cloro.absent_answer_code);
  const answer = answerSchema.safeParse(body);
  if (!answer.success) throw new ProviderError('parse_error');
  return answer.data;
}

export type CloroTaskFacts = {
  taskId: string;
  latencyMs: number | null;
  creditsCharged: number | null;
};

export function parseCloro(result: unknown, request: AnswerRequest, task: CloroTaskFacts): Answer {
  const answer = answerOf(result, request.logical_engine);
  const citations = citationsOf(answer);
  const retrieved = retrievedOf(answer.searchedPages ?? answer.sources);
  const searchEvents = searchEventsOf(answer.searchQueries);
  const usage = {
    uncached_input_tokens: null,
    cached_input_tokens: null,
    output_tokens: null,
    reasoning_tokens: null,
    total_tokens: null,
    web_search_requests: null,
    provider_cost_microusd: null,
  };
  return {
    logical_engine: request.logical_engine,
    transport_provider: request.transport_provider,
    transport_model: request.transport_model,
    answer_text: normalizeCloroMarkdown((answer.markdown?.trim() || answer.text?.trim()) ?? ''),
    search_used: citations.length > 0 || Boolean(retrieved?.length) || searchEvents.length > 0,
    search_events: searchEvents,
    citations,
    retrieved_sources: retrieved,
    finish_reason: 'unknown',
    raw_finish_reason: '',
    normalized_usage: usage,
    latency_ms: task.latencyMs,
    provider_metadata: {
      id: task.taskId,
      model: answer.model?.trim() || request.transport_model,
      credits_charged: task.creditsCharged,
      raw_finish_reason: '',
      usage,
      search_events: searchEvents,
      query_text_available: searchEvents.length > 0,
      citations,
    },
  };
}
