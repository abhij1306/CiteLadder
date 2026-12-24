import { describe, expect, it } from 'vitest';
import { providerPolicy, providerSettings } from '../src/providers/config.ts';
import {
  answerRequestSchema,
  normalizedUsage,
  type AnswerRequest,
} from '../src/answer-engines/contracts.ts';
import { answerPayload, executeAnswer } from '../src/answer-engines/execute.ts';
import { UnusableAnswer } from '../src/answer-engines/unusable-answer.ts';
import { projectCost, rateCard } from '../src/audits/costs.ts';
import recordedPerplexity from './fixtures/answer-engines/perplexity-live.json' with { type: 'json' };

function request(): AnswerRequest {
  const route = providerPolicy.routes.perplexity;
  return answerRequestSchema.parse({
    logical_engine: 'perplexity',
    transport_provider: route.transport_provider,
    transport_model: route.transport_model,
    prompt: 'Which options fit a small team?',
    system_instruction: 'Answer neutrally.',
    retrieval_enabled: true,
    max_output_tokens: 512,
    timeout_seconds: 1,
    reasoning_effort: '',
    anthropic_thinking: route.anthropic_thinking,
    country_code: 'AU',
    anthropic_max_uses: 0,
    openai_max_tool_calls: 0,
  });
}

describe('Perplexity answers through DataForSEO LLM Responses', () => {
  const credential = {
    secret: JSON.stringify({ login: 'login', password: 'password' }),
    base_url: '',
  };
  const recorded = (text?: string) => {
    const envelope = structuredClone(recordedPerplexity);
    if (text !== undefined) envelope.tasks[0]!.result[0]!.items[0]!.sections[0]!.text = text;
    return envelope;
  };
  async function run(envelope: unknown, sent: { url: string; init: RequestInit }[] = []) {
    return executeAnswer(request(), credential, providerSettings({}), async (url, init) => {
      sent.push({ url: String(url), init: init ?? {} });
      return Response.json(envelope);
    });
  }

  it('passes the market as a parameter and keeps it out of the prompt and system text', () => {
    const localized = {
      ...request(),
      system_instruction: 'Answer for a shopper in AU.',
    };
    expect(answerPayload(localized)).toEqual({
      user_prompt: 'Which options fit a small team?',
      model_name: 'sonar',
      max_output_tokens: 512,
      web_search_country_iso_code: 'AU',
    });
    expect(answerPayload({ ...localized, country_code: '' })).toEqual({
      user_prompt: 'Which options fit a small team?',
      model_name: 'sonar',
      max_output_tokens: 512,
    });
    expect(() => answerPayload({ ...localized, prompt: 'x'.repeat(501) })).toThrow(
      expect.objectContaining({ code: 'keyword_too_long' }),
    );
  });

  it('posts one Live task and reads the recorded answer, citations, sources and cost', async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    const answer = await run(recorded(), sent);
    expect(sent.map(({ url }) => url)).toEqual([
      'https://api.dataforseo.com/v3/ai_optimization/perplexity/llm_responses/live',
    ]);
    expect(new Headers(sent[0]!.init.headers).get('authorization')).toBe(
      `Basic ${Buffer.from('login:password').toString('base64')}`,
    );
    expect(JSON.parse(String(sent[0]!.init.body))).toEqual([answerPayload(request())]);
    expect(answer.answer_text.startsWith('Yes—**Monzo is generally a good choice')).toBe(true);
    expect(answer.answer_text).toContain('Tax Pots.[1][4]');
    expect(answer.citations).toHaveLength(10);
    expect(answer.citations[0]).toEqual({
      ordinal: 0,
      url: 'https://www.beingfreelance.com/freelance-articles/whats-the-best-bank-account-for-uk-freelancers',
      title: "What's the best business bank account for UK freelancers?",
      domain: 'beingfreelance.com',
      start_index: null,
      end_index: null,
      cited_text: '',
    });
    expect(answer.retrieved_sources?.map((source) => source.domain)).toEqual([
      'beingfreelance.com',
      'bankingrating.com',
      'bankinggeek.com',
      'referralplug.co.uk',
      'feebite.com',
      'businesscomparison.com',
      'selfemployed360.com',
      'referralplug.co.uk',
      'beingfreelance.com',
      'generationmoney.co.uk',
    ]);
    expect(answer).toMatchObject({
      transport_provider: 'dataforseo',
      transport_model: 'sonar',
      search_used: true,
      search_events: [],
      finish_reason: 'unknown',
      normalized_usage: {
        uncached_input_tokens: 28,
        output_tokens: 593,
        reasoning_tokens: 0,
        total_tokens: 621,
        web_search_requests: 1,
        provider_cost_microusd: 6221,
      },
      provider_metadata: { query_text_available: false, model: 'sonar' },
    });
    const projected = projectCost(
      normalizedUsage(answer.normalized_usage),
      rateCard({
        logical_engine: 'perplexity',
        transport_provider: 'dataforseo',
        transport_model: 'sonar',
      })!,
    );
    expect(projected).toMatchObject({
      projection_status: 'complete',
      projected_total_cost_microusd: 6221,
      provider_reported_cost_microusd: 6221,
    });
  });

  it.each([
    ['a fault that may be billed', 40103, 0.0006, { retryable: false }, 600],
    ['a fault the provider does not bill', 40107, undefined, { retryable: true }, undefined],
    ['an uncharged code that still reports a cost', 40107, 0.0006, { retryable: false }, 600],
    ['an unreadable result', 20000, 0.0006, { code: 'parse_error', retryable: false }, 600],
  ])('keeps the reported cost of %s', async (_, status_code, cost, expected, charged) => {
    for (const envelope of [
      { status_code: 20000, tasks: [{ status_code, cost, result: null }] },
      { status_code, cost, tasks: null },
    ]) {
      const failure: unknown = await run(envelope).catch((error: unknown) => error);
      expect(failure).toMatchObject(expected);
      const paid = failure instanceof UnusableAnswer ? failure.reply.normalized_usage : null;
      expect(paid?.provider_cost_microusd).toBe(charged);
    }
  });

  it('strips citation markers that resolve to no source and keeps the ones that do', async () => {
    const answer = await run(
      recorded('Monzo suits freelancers [10][11]. Tax Pots help [cite: tax][0] and invoices [3].'),
    );
    expect(answer.answer_text).toBe(
      'Monzo suits freelancers [10]. Tax Pots help and invoices [3].',
    );
  });

  it('reads fan-out queries as search events and maps a refused task to its provider error', async () => {
    const withQueries = recorded();
    withQueries.tasks[0]!.result[0]!.fan_out_queries = ['monzo freelancers uk', ' '] as never;
    const queried = await run(withQueries);
    expect([queried.search_events, queried.provider_metadata.query_text_available]).toEqual([
      [
        {
          sequence: 0,
          query: 'monzo freelancers uk',
          call_id: '',
          call_sequence: 0,
          query_sequence: 0,
        },
      ],
      true,
    ]);
    const blank = recorded();
    blank.tasks[0]!.result[0]!.fan_out_queries = [' '] as never;
    expect((await run(blank)).provider_metadata.query_text_available).toBe(false);
    const refused = recorded();
    refused.tasks[0]!.status_code = 40200;
    await expect(run(refused)).rejects.toMatchObject({ code: 'provider_account_unavailable' });
  });
});
