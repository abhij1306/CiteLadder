import { z } from 'zod';
import { normalizeDomain as domain } from '../analysis/domains.ts';
import { usageCount } from './parse.ts';
import type {
  Answer,
  AnswerRequest,
  Citation,
  FinishReason,
  RetrievedSource,
  SearchEvent,
  Usage,
} from './contracts.ts';

const USD_TICKS_PER_MICROUSD = 10_000;
const NUMBERED_LINK = /^\[\[\d+\]\]\((.+)\)$/su;

const sourceSchema = z.object({ url: z.string().nullish(), title: z.string().nullish() });
const annotationSchema = z.object({
  type: z.string().nullish(),
  url: z.string().nullish(),
  start_index: z.number().nullish(),
  end_index: z.number().nullish(),
});
const contentSchema = z.object({
  type: z.string().nullish(),
  text: z.string().nullish(),
  annotations: z.array(annotationSchema).nullish(),
});
const itemSchema = z.object({
  type: z.string().nullish(),
  id: z.string().nullish(),
  call_id: z.string().nullish(),
  name: z.string().nullish(),
  input: z.string().nullish(),
  action: z
    .object({
      query: z.string().nullish(),
      queries: z.array(z.string()).nullish(),
      sources: z.array(sourceSchema).nullish(),
    })
    .nullish(),
  content: z.array(contentSchema).nullish(),
});
const responseSchema = z.object({
  id: z.string().nullish(),
  model: z.string().nullish(),
  status: z.string().nullish(),
  incomplete_details: z.object({ reason: z.string().nullish() }).nullish(),
  output: z.array(itemSchema).nullish(),
  citations: z.array(z.string()).nullish(),
  usage: z.record(z.string(), z.unknown()).nullish(),
});
type Item = z.infer<typeof itemSchema>;
type Content = z.infer<typeof contentSchema>;

const FINISH: Record<string, FinishReason> = {
  completed: 'stop',
  failed: 'error',
  cancelled: 'cancelled',
  in_progress: 'paused',
  queued: 'paused',
  max_output_tokens: 'length',
  content_filter: 'content_filter',
};

function approximateLocation(request: AnswerRequest) {
  return request.country_code
    ? { user_location: { type: 'approximate', country: request.country_code.toUpperCase() } }
    : {};
}

export function grokPayload(request: AnswerRequest): Record<string, unknown> {
  return {
    model: request.transport_model,
    input: request.prompt,
    store: false,
    max_output_tokens: request.max_output_tokens,
    ...(request.system_instruction ? { instructions: request.system_instruction } : {}),
    ...(request.retrieval_enabled
      ? {
          tools: [{ type: 'web_search', ...approximateLocation(request) }, { type: 'x_search' }],
          include: ['web_search_call.action.sources'],
        }
      : {}),
  };
}

function numberedLinks(content: Content): Omit<Citation, 'ordinal'>[] {
  const chars = Array.from(content.text ?? '');
  return (content.annotations ?? []).flatMap((annotation) => {
    const url = annotation.url?.trim() ?? '';
    const start = usageCount(annotation.start_index);
    const end = usageCount(annotation.end_index);
    if (annotation.type !== 'url_citation' || !url || start === null || end === null) return [];
    if (start >= end || end > chars.length) return [];
    const marker = chars.slice(start, end).join('');
    if (NUMBERED_LINK.exec(marker)?.[1]?.trim() !== url) return [];
    return [
      {
        url,
        title: '',
        domain: domain(url),
        start_index: start,
        end_index: end,
        cited_text: marker,
      },
    ];
  });
}

function isXSearch(item: Item) {
  return (
    item.type === 'custom_tool_call' &&
    ((item.call_id ?? '').startsWith('xs_') || (item.name ?? '').startsWith('x_'))
  );
}

function xSearchQuery(input: string | null | undefined) {
  if (!input) return '';
  try {
    const parsed = z.object({ query: z.string() }).safeParse(JSON.parse(input));
    return parsed.data?.query.trim() ?? '';
  } catch {
    return '';
  }
}

function callQueries(item: Item) {
  if (isXSearch(item)) return [xSearchQuery(item.input)];
  const query = item.action?.query?.trim() ?? '';
  const listed = (item.action?.queries ?? []).map((value) => value.trim()).filter(Boolean);
  const queries = [...(query && !listed.includes(query) ? [query] : []), ...listed];
  return queries.length ? queries : [''];
}

function searchEvents(calls: Item[]): SearchEvent[] {
  return calls
    .flatMap((call, callIndex) =>
      callQueries(call).map((query, index) => ({
        sequence: 0,
        query,
        call_id: call.call_id ?? call.id ?? '',
        call_sequence: callIndex,
        query_sequence: index,
      })),
    )
    .map((event, sequence) => ({ ...event, sequence }));
}

function retrievedSources(
  searches: Item[],
  citations: readonly string[] | null | undefined,
): RetrievedSource[] | null {
  if (!citations && searches.every((call) => !call.action?.sources)) return null;
  const found = [
    ...searches.flatMap((call) => call.action?.sources ?? []),
    ...(citations ?? []).map((url) => ({ url, title: '' })),
  ];
  const sources: RetrievedSource[] = [];
  const seen = new Set<string>();
  for (const source of found) {
    const url = source.url?.trim() ?? '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
    sources.push({
      ordinal: sources.length,
      url,
      title: source.title?.trim() ?? '',
      domain: domain(url),
    });
  }
  return sources;
}

function record(value: unknown) {
  return z.record(z.string(), z.unknown()).safeParse(value).data ?? {};
}

function usageOf(
  raw: Record<string, unknown>,
  tools: Record<string, unknown>,
  webSearchCalls: number,
): Usage {
  const input = usageCount(raw.input_tokens);
  const cached = usageCount(record(raw.input_tokens_details).cached_tokens);
  const ticks = usageCount(raw.cost_in_usd_ticks);
  const output = usageCount(raw.output_tokens);
  const reasoning = usageCount(record(raw.output_tokens_details).reasoning_tokens);
  return {
    uncached_input_tokens: input !== null && cached !== null ? Math.max(0, input - cached) : input,
    cached_input_tokens: cached,
    output_tokens: output !== null && reasoning !== null ? Math.max(0, output - reasoning) : output,
    reasoning_tokens: reasoning,
    total_tokens: usageCount(raw.total_tokens),
    web_search_requests: usageCount(tools.web_search_calls) ?? webSearchCalls,
    provider_cost_microusd: ticks === null ? null : Math.round(ticks / USD_TICKS_PER_MICROUSD),
  };
}

export function parseGrok(payload: unknown, request: AnswerRequest, latencyMs = 0): Answer {
  const source = responseSchema.parse(payload);
  const items = source.output ?? [];
  const webSearches = items.filter((item) => item.type === 'web_search_call');
  const calls = items.filter((item) => item.type === 'web_search_call' || isXSearch(item));
  const blocks = items
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content ?? [])
    .filter((block) => block.type === 'output_text');
  const citations = blocks.flatMap(numberedLinks).map((item, ordinal) => ({ ...item, ordinal }));
  const events = searchEvents(calls);
  const rawUsage = source.usage ?? {};
  const toolUsage = record(rawUsage.server_side_tool_usage_details);
  const usage = usageOf(rawUsage, toolUsage, webSearches.length);
  const rawFinish = source.incomplete_details?.reason?.trim() || source.status?.trim() || '';
  const model = source.model?.trim() || request.transport_model;
  return {
    logical_engine: request.logical_engine,
    transport_provider: request.transport_provider,
    transport_model: model,
    answer_text: blocks
      .map((block) => block.text?.trim() ?? '')
      .filter(Boolean)
      .join('\n\n'),
    search_used: calls.length > 0 || citations.length > 0,
    search_events: events,
    citations,
    retrieved_sources: retrievedSources(webSearches, source.citations),
    finish_reason: FINISH[rawFinish] ?? 'unknown',
    raw_finish_reason: rawFinish,
    normalized_usage: usage,
    latency_ms: latencyMs,
    provider_metadata: {
      id: source.id ?? '',
      model,
      status: source.status ?? '',
      raw_finish_reason: rawFinish,
      usage,
      search_events: events,
      query_text_available: events.some((event) => event.query),
      citations,
      x_search_calls: usageCount(toolUsage.x_search_calls),
      x_posts_fetched: usageCount(toolUsage.x_posts_fetched),
    },
  };
}
