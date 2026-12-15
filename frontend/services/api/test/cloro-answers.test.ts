import { describe, expect, it } from 'vitest';
import { providerPolicy, providerSettings, type Engine } from '../src/providers/config.ts';
import { answerRequestSchema, type AnswerRequest } from '../src/answer-engines/contracts.ts';
import { cloroTask, parseCloro } from '../src/answer-engines/cloro.ts';
import { createCloroClient } from '../src/answer-engines/cloro-tasks.ts';
import { finished } from '../src/answer-engines/execute.ts';
import recorded from './fixtures/answer-engines/cloro-responses.json' with { type: 'json' };

function request(engine: Engine, country_code = 'gb'): AnswerRequest {
  const route = providerPolicy.routes[engine];
  return answerRequestSchema.parse({
    logical_engine: engine,
    transport_provider: route.transport_provider,
    transport_model: route.transport_model,
    prompt: ' Which running shoes suit beginners? ',
    system_instruction: 'Answer neutrally.',
    retrieval_enabled: true,
    max_output_tokens: 512,
    timeout_seconds: 1,
    reasoning_effort: '',
    anthropic_thinking: null,
    country_code,
    anthropic_max_uses: 0,
    openai_max_tool_calls: 0,
  });
}

const facts = { taskId: 'task-1', latencyMs: 900, creditsCharged: 6 };
async function run(answerRequest: AnswerRequest, reply: { result: unknown }) {
  return finished(
    parseCloro(reply.result, answerRequest, facts),
    reply.result,
    providerSettings({}),
  );
}

describe('cloro consumer-app answers', () => {
  it.each([
    [
      'chatgpt_full_cloro',
      'CHATGPT',
      'prompt',
      { markdown: true, searchQueries: true },
      { legacy: true },
    ],
    ['chatgpt_search_cloro', 'CHATGPT', 'prompt', { markdown: true }, {}],
    ['google_ai_overview_cloro', 'GOOGLE', 'query', { aioverview: { markdown: true } }, {}],
    ['google_ai_mode_cloro', 'AIMODE', 'prompt', { markdown: true }, {}],
    ['gemini_cloro', 'GEMINI', 'prompt', { markdown: true }, {}],
    ['bing_ai_mode', 'BING_AIMODE', 'prompt', { markdown: true }, {}],
    ['meta_ai', 'META_AI', 'prompt', { markdown: true }, {}],
  ] as const)(
    '%s queues a %s task with the prompt and market',
    (engine, taskType, field, include, options) => {
      expect(cloroTask(request(engine), 'key-1')).toEqual({
        taskType,
        idempotencyKey: 'key-1',
        deliverWithinMinutes: 1380,
        payload: {
          [field]: 'Which running shoes suit beginners?',
          country: 'GB',
          ...options,
          include,
        },
      });
      expect(cloroTask(request(engine, ''), 'key-1').payload.country).toBe('US');
    },
  );

  it('reads cited pills, deduplicated sources and the charged credits from a recorded Bing AI Mode answer', async () => {
    const answer = await run(request('bing_ai_mode'), recorded.bing_ai_mode);
    expect(
      answer.answer_text.startsWith('Small marketing agencies most commonly use **NetHunt CRM**'),
    ).toBe(true);
    expect(answer.citations.map((citation) => [citation.ordinal, citation.domain])).toEqual([
      [0, 'nethunt.com'],
      [1, 'nethunt.com'],
      [2, 'nethunt.com'],
      [3, 'nethunt.com'],
    ]);
    expect(answer.retrieved_sources?.map((source) => source.domain)).toEqual([
      'nethunt.com',
      'forbes.com',
      'leadsavvy.pro',
    ]);
    expect(answer).toMatchObject({
      transport_provider: 'cloro',
      transport_model: 'bing-aimode',
      search_used: true,
      search_events: [],
      provider_metadata: { id: 'task-1', credits_charged: 6, model: 'bing-aimode' },
    });
  });

  it('reads every page Meta AI searched as retrieved and its search step as a search event', async () => {
    const answer = await run(request('meta_ai'), recorded.meta_ai);
    expect(answer.citations.map((citation) => citation.domain)).toEqual([
      'software.firstreviewers.com',
      'velotouch.com',
      'runsonwhat.com',
      'mentionfox.com',
    ]);
    expect(answer.retrieved_sources?.map((source) => source.domain)).toEqual([
      'runsonwhat.com',
      'strategicrevenueinsights.com',
      'resonatehq.com',
      'stackedreview.com',
      'destinationcrm.com',
    ]);
    expect(answer.search_events.map((event) => event.query)).toEqual([
      'Searching CRM usage trends',
    ]);
  });

  it('keeps ChatGPT fan-out queries and cites its sources when the answer has no pills', async () => {
    const answer = await run(request('chatgpt_full_cloro'), recorded.chatgpt);
    expect(answer.search_events.map((event) => event.query)).toEqual([
      'best running shoes for flat feet 2026',
    ]);
    expect(answer.citations.map((citation) => citation.url)).toEqual([
      'https://www.runnersworld.com/gear/flat-feet',
      'https://www.brooksrunning.com/adrenaline',
      'https://www.runnersworld.com/gear/flat-feet',
    ]);
    expect(answer.retrieved_sources).toHaveLength(2);
    expect(answer.provider_metadata).toMatchObject({
      model: 'gpt-5-3',
      query_text_available: true,
    });
  });

  it('reads the AI Overview from a Google Search reply and reports an absent one as its own outcome', async () => {
    const overview = await run(request('google_ai_overview_cloro'), recorded.google_ai_overview);
    expect(overview.answer_text).toContain(
      '**CRM (Customer Relationship Management) for small agencies**',
    );
    expect(overview.citations.map((citation) => citation.domain)).toEqual([
      'salesforce.com',
      'hubspot.com',
      'uschamber.com',
      'uschamber.com',
    ]);
    await expect(
      run(request('google_ai_overview_cloro'), recorded.google_without_ai_overview),
    ).rejects.toMatchObject({ code: 'no_ai_overview', retryable: false });
    await expect(
      run(request('google_ai_overview_cloro'), {
        ...recorded.google_without_ai_overview,
        result: { aioverview: null },
      }),
    ).rejects.toMatchObject({ code: 'no_ai_overview', retryable: false });
    await expect(
      run(request('google_ai_mode_cloro'), recorded.google_without_ai_overview),
    ).rejects.toMatchObject({ code: 'empty_answer' });
  });

  it.each([
    [
      403,
      { success: false, error: { code: 'INSUFFICIENT_CREDITS', message: 'Insufficient credits' } },
      'provider_account_unavailable',
      false,
    ],
    [
      401,
      { success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid API key' } },
      'auth_failure',
      false,
    ],
    [
      429,
      { success: false, error: { code: 'CONCURRENCY_LIMIT_EXCEEDED', message: 'Too many' } },
      'rate_limit',
      true,
    ],
    [
      502,
      { success: false, error: { code: 'EXTERNAL_SERVICE_ERROR', message: 'Provider error' } },
      'server_error',
      true,
    ],
  ] as const)('maps HTTP %i to %s', async (status, body, code, retryable) => {
    const client = createCloroClient(
      { secret: 'cloro-test-key', base_url: '' },
      providerSettings({}),
      {
        send: async () => Response.json(body, { status }),
      },
    );
    await expect(client.submit(cloroTask(request('gemini_cloro'), 'key-1'))).rejects.toMatchObject({
      code,
      retryable,
    });
  });

  it('folds ChatGPT product cards into one line each: store, price, product and link', async () => {
    const markdown = [
      '## Cheapest towels',
      '1. BIG W',
      'Cheapest found',
      '# $2.50',
      'Brilliant Basics bath towel.',
      '[Shop BIG W towels](https://www.bigw.com.au/towels)',
      '2. Kmart',
      '# $8',
      'Australian cotton ribbed bath towel.',
      'Prices may change.',
      'Stores vary by state.',
    ].join('\n\n');
    const answer = await run(request('chatgpt_search_cloro'), { result: { markdown } });
    expect(answer.answer_text).toBe(
      [
        '## Cheapest towels',
        [
          '1. **BIG W** · Cheapest found — $2.50: Brilliant Basics bath towel. [Shop BIG W towels](https://www.bigw.com.au/towels)',
          '2. **Kmart** — $8: Australian cotton ribbed bath towel. Prices may change.',
        ].join('\n'),
        'Stores vary by state.',
      ].join('\n\n'),
    );
    const named = [
      '## Best cleansers',
      'Best overall',
      'CeraVe Hydrating Facial Cleanser',
      '## $16.19',
      'Target · ★ 4.6 (10,608 reviews)',
      '- Ceramides and hyaluronic acid.\n- Great for dry skin.',
      'Cetaphil Gentle Skin Cleanser',
      '## $5.24',
      'Ulta Beauty · ★ 4.5 (7,153 reviews)',
      '- Affordable everyday option.',
      'I picked these for mornings.',
    ].join('\n\n');
    expect(
      (await run(request('chatgpt_search_cloro'), { result: { markdown: named } })).answer_text,
    ).toBe(
      [
        '## Best cleansers',
        [
          '- **CeraVe Hydrating Facial Cleanser** · Best overall — $16.19 · Target · ★ 4.6 (10,608 reviews)',
          '  - Ceramides and hyaluronic acid.',
          '  - Great for dry skin.',
          '- **Cetaphil Gentle Skin Cleanser** — $5.24 · Ulta Beauty · ★ 4.5 (7,153 reviews)',
          '  - Affordable everyday option.',
        ].join('\n'),
        'I picked these for mornings.',
      ].join('\n\n'),
    );
    const widget = [
      '### Serums',
      '<row align=start gap={3}>',
      '<AsyncImage ref="turn1product0" maxWidth="108px"/>',
      '<text weight="semibold"><Entity ref="turn1product0" value="Holy Hydration Serum"/></text>',
      '<title size="lg">{turn1product0.displayed\\_price}</title>',
      '- Plumps skin.',
      '</row>',
      '<divider color="subtle"/>',
      '<text weight="semibold"><Entity ref="turn1product2" value="INKEY Serum"/></text>',
      '- Fast-absorbing.',
      'See [A](https://a.example)[B](https://b.example).',
    ].join('\n');
    expect(
      (await run(request('chatgpt_search_cloro'), { result: { markdown: widget } })).answer_text,
    ).toBe(
      [
        '### Serums',
        '',
        '**Holy Hydration Serum**',
        '- Plumps skin.',
        '',
        '**INKEY Serum**',
        '- Fast-absorbing.',
        'See [A](https://a.example) · [B](https://b.example).',
      ].join('\n'),
    );
    const code = ['Example:', '    print("ok")', '```', '1. Buy milk', '', '### $5', '```'].join(
      '\n\n',
    );
    expect(
      (await run(request('chatgpt_search_cloro'), { result: { markdown: code } })).answer_text,
    ).toBe(code);
    const plain = await run(request('gemini_cloro'), recorded.bing_ai_mode);
    expect(plain.answer_text).toBe(recorded.bing_ai_mode.result.markdown.trim());
  });

  it('joins Google sentence fragments, resolves its links, titles its lists and folds its product carousels', async () => {
    const google = [
      'Ridge',
      'is the slim pick, while ',
      '[Dango](/url?sa=i&url=https://www.dangoproducts.com/wallets&ved=x)',
      'is modular. [Video](https://youtu.be/a)',
      'Why Ridge Wins',
      '  * **Slim:** two plates. Check out the ',
      'Ridge Founder Spec',
      '($95). [Guide](https://guide.example/a)',
      '  * **[Ekster Cardholder](/search?ibp=oshop&prds=1)**: pop-up cards.',
      'Popular Models',
      '* * *',
      '[Ridge Wallet - Carbon](/search?ibp=oshop&prds=2)',
      'A carbon-fiber option.',
      '* * *',
      '[Dango M4](/search?ibp=oshop&prds=3)',
      'a rail wallet.',
      'Pick Ridge for slimness. Code: `[x](/a)`',
      '    [y](/b)',
    ].join('\n\n');
    expect(
      (
        await run(request('google_ai_overview_cloro'), {
          result: { aioverview: { markdown: google } },
        })
      ).answer_text,
    ).toBe(
      [
        'Ridge is the slim pick, while [Dango](https://www.dangoproducts.com/wallets) is modular. [Video](https://youtu.be/a)',
        '### Why Ridge Wins',
        '  * **Slim:** two plates. Check out the Ridge Founder Spec ($95). [Guide](https://guide.example/a)',
        '  * **Ekster Cardholder**: pop-up cards.',
        '### Popular Models',
        '- **Ridge Wallet - Carbon**: A carbon-fiber option.\n- **Dango M4**: a rail wallet.',
        'Pick Ridge for slimness. Code: `[x](/a)`',
        '    [y](/b)',
      ].join('\n\n'),
    );
    const plainPrice = [
      '## Picks',
      'Bellroy Hide & Seek',
      '- Leather bifold.',
      '  [Shop Bellroy](https://bellroy.com/a)',
      'Ekster Wallet',
      '$129.00',
      'Ekster · 4.8/5 (17721 reviews)',
      '- Push-button access.',
    ].join('\n\n');
    expect(
      (await run(request('chatgpt_full_cloro'), { result: { markdown: plainPrice } })).answer_text,
    ).toBe(
      [
        '## Picks',
        '**Bellroy Hide & Seek**',
        '- Leather bifold.',
        '[Shop Bellroy](https://bellroy.com/a)',
        '- **Ekster Wallet** — $129.00 · Ekster · 4.8/5 (17721 reviews)\n  - Push-button access.',
      ].join('\n\n'),
    );
  });
});
