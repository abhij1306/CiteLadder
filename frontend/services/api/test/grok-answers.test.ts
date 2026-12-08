import { describe, expect, it } from 'vitest';
import { providerPolicy, providerSettings } from '../src/providers/config.ts';
import {
  answerRequestSchema,
  normalizedUsage,
  type AnswerRequest,
} from '../src/answer-engines/contracts.ts';
import { answerPayload, executeAnswer } from '../src/answer-engines/execute.ts';
import { projectCost, rateCard } from '../src/audits/costs.ts';
import recordedGrok from './fixtures/answer-engines/grok-responses.json' with { type: 'json' };

function request(): AnswerRequest {
  const route = providerPolicy.routes.grok;
  return answerRequestSchema.parse({
    logical_engine: 'grok',
    transport_provider: route.transport_provider,
    transport_model: route.transport_model,
    prompt: 'Which help desk fits a small team?',
    system_instruction: 'Answer neutrally.',
    retrieval_enabled: true,
    max_output_tokens: 512,
    timeout_seconds: 1,
    reasoning_effort: '',
    anthropic_thinking: route.anthropic_thinking,
    country_code: 'au',
    anthropic_max_uses: 0,
    openai_max_tool_calls: 0,
  });
}

function withAnswer(content: { text: string; annotations: unknown[] }) {
  const body = structuredClone(recordedGrok);
  return {
    ...body,
    output: body.output.map((item) =>
      item.type === 'message'
        ? { ...item, content: [{ type: 'output_text', logprobs: [], ...content }] }
        : item,
    ),
  };
}
const recordedText = recordedGrok.output.flatMap((item) =>
  (item.content ?? []).map((block) => block.text),
)[0]!;

async function run(body: unknown, sent: { url: string; init: RequestInit }[] = []) {
  return executeAnswer(
    request(),
    { secret: 'xai-key', base_url: '' },
    providerSettings({}),
    async (url, init) => {
      sent.push({ url: String(url), init: init ?? {} });
      return Response.json(body);
    },
  );
}

describe('Grok answers through the xAI Responses API', () => {
  it('asks with web and X search, the market as user location and the key as a bearer token', async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    await run(recordedGrok, sent);
    expect(sent.map(({ url }) => url)).toEqual(['https://api.x.ai/v1/responses']);
    expect(new Headers(sent[0]!.init.headers).get('authorization')).toBe('Bearer xai-key');
    expect(JSON.parse(String(sent[0]!.init.body))).toEqual({
      model: 'grok-4.7',
      input: 'Which help desk fits a small team?',
      store: false,
      max_output_tokens: 512,
      instructions: 'Answer neutrally.',
      tools: [
        { type: 'web_search', user_location: { type: 'approximate', country: 'AU' } },
        { type: 'x_search' },
      ],
      include: ['web_search_call.action.sources'],
    });
    expect(answerPayload({ ...request(), country_code: '' })).toMatchObject({
      tools: [{ type: 'web_search' }, { type: 'x_search' }],
    });
  });

  it('counts only numbered links as citations and sends the full citation list to read sources', async () => {
    const answer = await run(recordedGrok);
    expect(
      answer.citations.map((c) => [c.ordinal, c.url, c.domain, c.start_index, c.end_index]),
    ).toEqual([
      [0, 'https://acme.example/pricing', 'acme.example', 43, 78],
      [1, 'https://x.com/i/status/1991284813727474073', 'x.com', 113, 162],
      [2, 'https://acme.example/pricing', 'acme.example', 195, 230],
    ]);
    expect(answer.citations[1]!.cited_text).toBe(
      '[[2]](https://x.com/i/status/1991284813727474073)',
    );
    expect(answer.retrieved_sources?.map((source) => source.url)).toEqual([
      'https://acme.example/pricing',
      'https://reviews.example/help-desks',
      'https://x.com/i/status/1991284813727474073',
      'https://beta-help.example/',
      'https://x.com/i/user/1912644073896206336',
    ]);
    expect(answer.search_events.map((event) => [event.call_id, event.query])).toEqual([
      ['ws_1', 'best help desk software small team'],
      ['xs_4410', 'help desk small team recommendations'],
      ['xs_4411', ''],
    ]);
    expect(answer).toMatchObject({
      transport_provider: 'xai',
      transport_model: 'grok-4.7',
      search_used: true,
      finish_reason: 'stop',
      normalized_usage: {
        uncached_input_tokens: 3010,
        cached_input_tokens: 1200,
        output_tokens: 96,
        reasoning_tokens: 640,
        total_tokens: 4946,
        web_search_requests: 1,
        provider_cost_microusd: 31245,
      },
      provider_metadata: { query_text_available: true, x_search_calls: 2, x_posts_fetched: 14 },
    });
    const route = providerPolicy.routes.grok;
    expect(projectCost(normalizedUsage(answer.normalized_usage), rateCard(route)!)).toMatchObject({
      projection_status: 'complete',
      projected_total_cost_microusd: 6020 + 600 + 576 + 3840 + 5000,
      provider_reported_cost_microusd: 31245,
    });
  });

  it('records zero citations when Grok searched but wrote no numbered link', async () => {
    const plain = await run(
      withAnswer({ text: 'Acme Desk is a common pick for small teams.', annotations: [] }),
    );
    const unplaced = withAnswer({
      text: recordedText,
      annotations: [
        { type: 'url_citation', url: 'https://acme.example/pricing', title: '1' },
        { type: 'url_citation', url: 'https://beta-help.example/', start_index: 0, end_index: 9 },
        { type: 'url_citation', url: 'https://beta-help.example/', start_index: 43, end_index: 78 },
      ],
    });
    const listed = await run(unplaced);
    expect([plain.citations, listed.citations, plain.search_used, listed.search_used]).toEqual([
      [],
      [],
      true,
      true,
    ]);
    expect(listed.retrieved_sources).toHaveLength(5);
    const answerOnly = withAnswer({
      text: 'Acme Desk is a common pick for small teams.',
      annotations: [],
    });
    const unlisted = await run({
      ...answerOnly,
      output: answerOnly.output.filter((item) => item.type === 'message'),
      citations: null,
    });
    expect([plain.retrieved_sources?.length, unlisted.retrieved_sources]).toEqual([5, null]);
  });
});
