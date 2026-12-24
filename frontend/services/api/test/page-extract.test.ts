import { describe, expect, it, vi } from 'vitest';

import details from './fixtures/web-extract/batch-details.json' with { type: 'json' };
import progress from './fixtures/web-extract/batch-progress.json' with { type: 'json' };
import submitted from './fixtures/web-extract/batch-submitted.json' with { type: 'json' };
import result from './fixtures/web-extract/task-result.json' with { type: 'json' };
import { recordingMeter } from './meter-fixtures.ts';
import { FetchError } from '../src/safe-fetch.ts';
import { nimbleSettings } from '../src/web-evidence/nimble-client.ts';
import { pageExtract } from '../src/web-evidence/page-extract.ts';

const settings = {
  ...nimbleSettings({}),
  nimble_api_key: 'test-only',
  web_extract_poll_seconds: 0,
};
const urls = [
  'https://publisher.example/review',
  'https://bot-walled.example/',
  'https://slow.example/page',
];

function recorded(overrides: Record<string, () => Response> = {}) {
  const replies: Record<string, () => Response> = {
    'POST https://sdk.nimbleway.com/v2/extract/batch': () => Response.json(submitted),
    [`GET https://sdk.nimbleway.com/v2/batches/${submitted.batch_id}/progress`]: () =>
      Response.json(progress),
    [`GET https://sdk.nimbleway.com/v2/batches/${submitted.batch_id}`]: () =>
      Response.json(details),
    [`GET https://sdk.nimbleway.com/v2/tasks/${result.task_id}/results`]: () =>
      Response.json(result),
    ...overrides,
  };
  return vi.fn(async (url: unknown, init?: RequestInit) => {
    const reply = replies[`${init?.method} ${String(url)}`];
    if (!reply) throw new Error(`unexpected request ${init?.method} ${String(url)}`);
    return reply();
  });
}

function extractor(
  transport: ReturnType<typeof recorded>,
  options: { authorize?: (url: URL) => Promise<void>; key?: string } = {},
) {
  const { meter, features } = recordingMeter();
  const extractPages = pageExtract({
    authorize: options.authorize ?? (async () => {}),
    meter,
    feature: 'source_page_inspection',
    transport,
    settings: { ...settings, nimble_api_key: options.key ?? settings.nimble_api_key },
  });
  return { extractPages, features };
}

describe('extractPages', () => {
  it('reads batch results again after a gateway fault without submitting the batch twice', async () => {
    let reads = 0;
    const transport = recorded({
      [`GET https://sdk.nimbleway.com/v2/batches/${submitted.batch_id}`]: () =>
        ++reads === 1 ? new Response('', { status: 502 }) : Response.json(details),
    });
    const outcomes = await extractor(transport).extractPages(urls, { maxBytes: 100_000 });
    expect(outcomes.get(urls[0]!)?.kind).toBe('page');
    expect(reads).toBe(2);
    expect(transport.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('keeps waiting for a paid batch when one progress reading is unreadable', async () => {
    let polls = 0;
    const transport = recorded({
      [`GET https://sdk.nimbleway.com/v2/batches/${submitted.batch_id}/progress`]: () =>
        ++polls === 1 ? new Response('<html>') : Response.json(progress),
    });
    const outcomes = await extractor(transport).extractPages(urls, { maxBytes: 100_000 });
    expect(outcomes.get(urls[0]!)?.kind).toBe('page');
    expect(polls).toBe(2);
    expect(transport.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('submits one documented batch and keeps pages, provider blocks and unfinished tasks distinct', async () => {
    const transport = recorded();
    const { extractPages, features } = extractor(transport);
    const outcomes = await extractPages([...urls, urls[0]!], { maxBytes: 100_000 });

    expect(features).toEqual(['source_page_inspection']);
    const [endpoint, init] = transport.mock.calls[0]!;
    expect(endpoint).toBe('https://sdk.nimbleway.com/v2/extract/batch');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-only');
    expect(JSON.parse(String(init?.body))).toEqual({
      inputs: urls.map((url) => ({ url })),
      shared_inputs: { driver: 'auto', formats: ['html', 'headers'] },
    });

    const page = outcomes.get(urls[0]!);
    expect(page).toMatchObject({
      kind: 'page',
      via: { provider: 'nimble', driver: 'vx6' },
      page: {
        url: 'https://publisher.example/review/',
        status: 200,
        contentType: 'text/html; charset=utf-8',
        charset: 'utf-8',
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'last-modified': 'Mon, 07 Dec 2026 10:00:00 GMT',
        },
      },
    });
    expect(page?.kind === 'page' && page.page.body.toString('utf8')).toContain(
      '<h1>Acme review</h1>',
    );
    expect(outcomes.get(urls[1]!)).toEqual({
      requestedUrl: urls[1],
      via: { provider: 'nimble', driver: null },
      kind: 'blocked',
      reason: 'provider_anti_bot_blocked',
      status: 403,
    });
    expect(outcomes.get(urls[2]!)).toEqual({
      requestedUrl: urls[2],
      via: { provider: 'nimble', driver: null },
      kind: 'failed',
      reason: 'provider_timeout',
      status: null,
    });
    expect(outcomes.size).toBe(3);
  });

  it('refuses an oversized page and records a failed batch without throwing', async () => {
    const small = await extractor(recorded()).extractPages(urls, { maxBytes: 10 });
    expect(small.get(urls[0]!)).toMatchObject({
      kind: 'failed',
      reason: 'response_too_large',
      status: 200,
    });

    const refused = recorded({
      'POST https://sdk.nimbleway.com/v2/extract/batch': () => new Response('{}', { status: 402 }),
    });
    const failed = await extractor(refused).extractPages(urls, { maxBytes: 100_000 });
    expect(
      [...failed.values()].map((outcome) => [
        outcome.kind,
        outcome.via,
        'reason' in outcome && outcome.reason,
      ]),
    ).toEqual(urls.map(() => ['failed', null, 'provider_unavailable']));
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it('stops reading a page result that outgrows its budget', async () => {
    let pulled = 0;
    const endless = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            pulled++;
            controller.enqueue(new Uint8Array(1_048_576).fill(32));
            if (pulled > 200) controller.close();
          },
        }),
      );
    const transport = recorded({
      [`GET https://sdk.nimbleway.com/v2/tasks/${result.task_id}/results`]: endless,
    });
    const outcomes = await extractor(transport).extractPages(urls, { maxBytes: 100_000 });
    expect(outcomes.get(urls[0]!)).toMatchObject({ kind: 'failed', reason: 'response_too_large' });
    expect(pulled).toBeLessThan(20);
  });

  it('never sends a blocked domain, a non-web URL or any URL without a key', async () => {
    const transport = recorded();
    const { extractPages } = extractor(transport, {
      authorize: async (url) => {
        if (url.hostname === 'bot-walled.example') throw new FetchError('acquisition_unavailable');
      },
    });
    const outcomes = await extractPages(
      ['https://bot-walled.example/', 'ftp://files.example/page'],
      { maxBytes: 100_000 },
    );
    expect([...outcomes.values()].map((outcome) => 'reason' in outcome && outcome.reason)).toEqual([
      'acquisition_unavailable',
      'invalid_url',
    ]);
    expect(transport).not.toHaveBeenCalled();

    const keyless = extractor(transport, { key: '' });
    const unkeyed = await keyless.extractPages(urls, { maxBytes: 100_000 });
    expect(unkeyed.get(urls[0]!)).toMatchObject({ kind: 'failed', reason: 'provider_unavailable' });
    expect(transport).not.toHaveBeenCalled();
    expect(keyless.features).toEqual([]);
  });
});
