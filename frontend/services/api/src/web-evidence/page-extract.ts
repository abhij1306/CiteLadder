import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

import type { MeteredFeature } from '../models/pricing.ts';
import type { Meter } from '../models/metering.ts';
import { policy } from '../config.ts';
import { ApiError } from '../errors.ts';
import { ProviderResponseTooLargeError } from '../providers/response.ts';
import { failureFacts, getLogger } from '../logging.ts';
import { EVIDENCE_HEADERS, FetchError, publicUrl, type FetchedPage } from '../safe-fetch.ts';
import {
  meteredNimbleRequest,
  nimbleRequest,
  nimbleSettings,
  type NimbleClient,
} from './nimble-client.ts';

const config = policy.web_map;
const x = config.extract;
const logger = getLogger('web_evidence.page_extract');

const submittedSchema = z.object({
  batch_id: z.string().min(1),
  tasks: z.array(z.object({ id: z.string().min(1), input: z.unknown() }).nullable()),
});
const progressSchema = z.object({ completed: z.boolean() });
const taskSchema = z.object({
  id: z.string().min(1),
  state: z.string(),
  status_code: z.number().optional(),
  error_type: z.string().nullish(),
});
const detailsSchema = z.object({ tasks: z.array(taskSchema.nullable()) });
const resultSchema = z.object({
  url: z.string(),
  status: z.string().optional(),
  status_code: z.number().optional(),
  data: z.object({
    html: z.string().optional(),
    headers: z.record(z.string(), z.unknown()).optional(),
  }),
  metadata: z.object({ driver: z.string().optional() }).optional(),
});
const inputSchema = z.object({ url: z.string() });

export type ProviderFetch = { provider: typeof config.provider; driver: string | null };
export type ExtractOutcome = { requestedUrl: string; via: ProviderFetch | null } & (
  | { kind: 'page'; page: FetchedPage }
  | { kind: 'blocked' | 'failed'; reason: string; status: number | null }
);
type Task = z.infer<typeof taskSchema>;
type BatchOptions = Readonly<{ maxBytes: number; signal?: AbortSignal }>;

const BLOCKED = /block|captcha|bot/iu;
const sent: ProviderFetch = { provider: config.provider, driver: null };
const reasonCode = (prefix: string, value: string) =>
  `${prefix}_${value.toLowerCase().replaceAll(/[^a-z0-9]+/gu, '_')}`.slice(0, 48);

function refusal(
  requestedUrl: string,
  reason: string,
  fetched: { via: ProviderFetch; status: number | null } | null = null,
): ExtractOutcome {
  const via = fetched?.via ?? null;
  const status = fetched?.status ?? null;
  const kind = via && BLOCKED.test(reason) ? 'blocked' : 'failed';
  return { requestedUrl, via, kind, reason, status };
}

class Retained {
  #bytes = 0;
  keep(outcome: ExtractOutcome) {
    if (outcome.kind !== 'page') return outcome;
    const { requestedUrl, via, page } = outcome;
    if (this.#bytes + page.body.length <= x.retained_max_bytes) {
      this.#bytes += page.body.length;
      return outcome;
    }
    return refusal(requestedUrl, 'batch_too_large', via && { via, status: page.status });
  }
}

function evidenceHeaders(raw: Record<string, unknown> | undefined) {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw ?? {})) {
    const key = name.toLowerCase();
    if (typeof value === 'string' && EVIDENCE_HEADERS.includes(key)) headers[key] = value;
  }
  return headers;
}

function resultOutcome(
  body: z.infer<typeof resultSchema>,
  request: { url: string; status: number | null; maxBytes: number },
): ExtractOutcome {
  const { url, status } = request;
  const via = { provider: config.provider, driver: body.metadata?.driver ?? null };
  const code = body.status_code ?? status;
  if (body.status && body.status !== 'success')
    return refusal(url, reasonCode('provider', body.status), { via, status: code });
  if (body.data.html === undefined || code === null)
    return refusal(url, 'provider_empty', { via, status: code });
  if (Buffer.byteLength(body.data.html, 'utf8') > request.maxBytes)
    return refusal(url, 'response_too_large', { via, status: code });
  const html = Buffer.from(body.data.html, 'utf8');
  const headers = evidenceHeaders(body.data.headers);
  const page: FetchedPage = {
    url: URL.canParse(body.url) ? body.url : url,
    status: code,
    contentType: headers['content-type'] ?? 'text/html',
    body: html,
    charset: 'utf-8',
    headers,
  };
  return { requestedUrl: url, via, kind: 'page', page } satisfies ExtractOutcome;
}

export function pageExtract(context: {
  authorize: (url: URL) => Promise<void>;
  meter: Meter;
  feature: MeteredFeature;
  transport?: typeof fetch;
  settings?: NimbleClient['settings'];
}) {
  const { authorize, meter, feature, transport = fetch, settings = nimbleSettings() } = context;
  const client = { settings, transport };
  const failure = 'web_extract_failed';
  const read = <T>(
    url: string,
    schema: z.ZodType<T>,
    { signal, maxBytes = x.control_max_bytes }: { signal?: AbortSignal; maxBytes?: number },
  ) => nimbleRequest(client, { url, failure, schema, signal, maxBytes });

  async function admit(url: string) {
    try {
      await authorize(publicUrl(url));
      return null;
    } catch (error) {
      if (error instanceof FetchError) return refusal(url, error.code);
      throw error;
    }
  }

  async function taskOutcome(task: Task, url: string, options: BatchOptions) {
    const status = task.status_code ?? null;
    if (task.state === 'error')
      return refusal(url, reasonCode('provider', task.error_type ?? 'error'), {
        via: sent,
        status,
      });
    if (task.state !== 'success') return refusal(url, 'provider_timeout', { via: sent, status });
    const results = `${x.tasks_endpoint}/${encodeURIComponent(task.id)}/results`;
    const body = await read(results, resultSchema, {
      signal: options.signal,
      maxBytes: x.control_max_bytes + Math.ceil(options.maxBytes * x.envelope_ratio),
    });
    return resultOutcome(body, { url, status, maxBytes: options.maxBytes });
  }

  async function settle(batchId: string, options: BatchOptions) {
    const batch = `${x.batches_endpoint}/${encodeURIComponent(batchId)}`;
    const deadline = performance.now() + settings.web_extract_timeout_seconds * 1000;
    let completed = false;
    while (!completed && performance.now() < deadline) {
      await delay(settings.web_extract_poll_seconds * 1000, undefined, { signal: options.signal }); // NOSONAR
      completed = await read(`${batch}/progress`, progressSchema, { signal: options.signal }) // NOSONAR
        .then((progress) => progress.completed)
        .catch((error: unknown) => {
          options.signal?.throwIfAborted();
          logger.info('web_extract_progress_failed', failureFacts(error));
          return false;
        });
    }
    return (await read(batch, detailsSchema, { signal: options.signal })).tasks;
  }

  async function runBatch(urls: readonly string[], options: BatchOptions, retained: Retained) {
    const submitted = await meteredNimbleRequest(
      client,
      { meter, feature, model: x.provider_version, requests: urls.length },
      {
        url: x.batch_endpoint,
        failure,
        schema: submittedSchema,
        maxBytes: x.control_max_bytes,
        body: {
          inputs: urls.map((url) => ({ url })),
          shared_inputs: { driver: x.driver, formats: x.formats },
        },
        signal: options.signal,
      },
    );
    const requested = new Set(urls);
    const owners = new Map(
      submitted.tasks.flatMap((task, index) => {
        if (!task) return [];
        const input = inputSchema.safeParse(task.input);
        const url = input.success && requested.has(input.data.url) ? input.data.url : urls[index];
        return url ? [[task.id, url] as const] : [];
      }),
    );
    const tasks = (await settle(submitted.batch_id, options)).flatMap((task) => {
      const url = task && owners.get(task.id);
      return task && url ? [[task, url] as const] : [];
    });
    const outcomes = new Map<string, ExtractOutcome>();
    const queue = tasks.values();
    await Promise.all(
      Array.from({ length: Math.min(x.result_concurrency, tasks.length) }, async () => {
        for (const [task, url] of queue) {
          try {
            outcomes.set(url, retained.keep(await taskOutcome(task, url, options))); // NOSONAR
          } catch (error) {
            options.signal?.throwIfAborted();
            logger.info('web_extract_result_failed', failureFacts(error));
            const reason =
              error instanceof ProviderResponseTooLargeError
                ? 'response_too_large'
                : 'provider_error';
            outcomes.set(url, refusal(url, reason, { via: sent, status: null }));
          }
        }
      }),
    );
    for (const url of urls)
      if (!outcomes.has(url))
        outcomes.set(url, refusal(url, 'provider_timeout', { via: sent, status: null }));
    return outcomes;
  }

  return async function extractPages(
    urls: readonly string[],
    options: BatchOptions,
  ): Promise<Map<string, ExtractOutcome>> {
    const unique = [...new Set(urls)];
    const refused = await Promise.all(unique.map(admit));
    const outcomes = new Map<string, ExtractOutcome>();
    const admitted: string[] = [];
    const retained = new Retained();
    unique.forEach((url, index) => {
      const outcome = refused[index];
      if (outcome) outcomes.set(url, outcome);
      else admitted.push(url);
    });
    for (let start = 0; start < admitted.length; start += x.max_urls) {
      const chunk = admitted.slice(start, start + x.max_urls);
      let settled: Map<string, ExtractOutcome>;
      try {
        if (!settings.nimble_api_key) throw new Error('web_extract_unavailable');
        settled = await runBatch(chunk, options, retained); // NOSONAR
      } catch (error) {
        options.signal?.throwIfAborted();
        logger.warning('web_extract_batch_failed', failureFacts(error));
        const reason = error instanceof ApiError ? error.code : 'provider_unavailable';
        settled = new Map(chunk.map((url) => [url, refusal(url, reason)]));
      }
      for (const [url, outcome] of settled) outcomes.set(url, outcome);
    }
    return outcomes;
  };
}
export type ExtractPages = ReturnType<typeof pageExtract>;
