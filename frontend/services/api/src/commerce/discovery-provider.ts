import { createHash } from 'node:crypto';
import { z } from 'zod';
import { policy } from '../config.ts';
import { resolveSettingSpec, type SettingSource } from '../config/settings.ts';
import { discoverySettings } from '../projects/discovery-inputs.ts';
import { createResearchClient, ResearchBudget } from '../projects/research-evidence.ts';
import { ProviderError } from '../providers/errors.ts';
import { boundedJson, discardBody, reportUnreadable } from '../providers/response.ts';
import { providerErrorCode } from '../models/http.ts';
import type { Meter } from '../models/metering.ts';
import { assertMetered } from '../models/meter-scope.ts';
import { failureFacts, getLogger } from '../logging.ts';

const p = policy.commerce.discovery;
const result = z.object({
  url: z.string(),
  title: z.string(),
  content: z.string().default(''),
  source_id: z.string().optional(),
  processing_version: z.string().optional(),
  provider: z.string().optional(),
});
export type SearchResult = z.infer<typeof result>;
export type SearchOutcome = {
  status: 'succeeded' | 'failed' | 'unavailable';
  errorCode: string;
  retry: boolean;
  results: SearchResult[];
  providerVersion?: string;
};
/** Every Tavily and Keenable request is metered for the workspace. */
export type CompetitorSearch = (
  query: string,
  locale: string,
  meter: Meter,
) => Promise<SearchOutcome>;
const FEATURE = 'commerce_competitor_discovery';
const logger = getLogger('commerce.discovery');

function logSearchFailure(provider: string, error: unknown, startedAt: number) {
  logger.warning('commerce_competitor_search_failed', {
    provider,
    ...failureFacts(error),
    elapsed_ms: Math.round(performance.now() - startedAt),
  });
}

function requireOk(response: Response) {
  if (response.ok) return;
  discardBody(response);
  throw new ProviderError(providerErrorCode(response.status));
}

function tavilyResults(body: unknown): SearchResult[] {
  const received = z.object({ results: z.array(z.unknown()) }).parse(body).results;
  const kept = received.slice(0, p.provider_result_limit);
  const read = kept.flatMap((item) => {
    const parsed = result.safeParse(item);
    if (!parsed.success) return [];
    const sourceId = createHash('sha256').update(JSON.stringify(item)).digest('hex');
    return [
      {
        ...parsed.data,
        source_id: parsed.data.source_id ?? sourceId,
        processing_version: p.provider_version,
        provider: 'tavily',
      },
    ];
  });
  if (kept.length && !read.length) throw new ProviderError('parse_error');
  reportUnreadable('tavily', { received: kept.length, read: read.length });
  return read;
}

export function competitorSearch(
  env: SettingSource = process.env,
  transport: typeof fetch = fetch,
): CompetitorSearch {
  const setting = (name: keyof typeof p.settings) => resolveSettingSpec(p.settings[name], env);
  const key = String(setting('tavily_api_key'));
  const endpoint = String(setting('tavily_endpoint'));
  const timeout = Number(setting('tavily_timeout_seconds'));
  const research = { ...discoverySettings(env), keenable_snippet_max_chars: p.snippet_chars };
  return async (query, locale, meter) => {
    let failed = false;
    if (key) {
      const startedAt = performance.now();
      try {
        const url = new URL(endpoint);
        if (
          url.origin !== 'https://api.tavily.com' ||
          url.pathname !== '/search' ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        )
          throw new Error('Invalid Tavily destination');
        const signal = AbortSignal.timeout(timeout * 1000);
        const response = await meter.call(
          FEATURE,
          { provider: 'tavily', model: 'tavily' },
          async () => {
            assertMetered('tavily');
            const value = await transport(url, {
              method: 'POST',
              redirect: 'error',
              headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
              signal,
              body: JSON.stringify({
                query: `${query} ${locale}`.trim(),
                search_depth: 'basic',
                max_results: p.provider_result_limit,
                include_answer: false,
                include_raw_content: false,
              }),
            });
            requireOk(value);
            return { value, usage: null };
          },
        );
        const results = tavilyResults(await boundedJson(response, p.response_max_bytes, signal));
        return {
          status: 'succeeded',
          errorCode: '',
          retry: false,
          providerVersion: p.provider_version,
          results,
        };
      } catch (error) {
        logSearchFailure('tavily', error, startedAt);
        failed = true;
      }
    }
    if (!research.keenable_api_key)
      return {
        status: 'unavailable',
        errorCode: failed ? 'provider_failed' : 'provider_unavailable',
        retry: failed,
        results: [],
      };
    const startedAt = performance.now();
    try {
      const client = createResearchClient(
        research,
        new ResearchBudget(research.keenable_total_call_cap),
        transport,
        { meter, feature: FEATURE },
      );
      const items = await client.search(query, null, { maximum: p.provider_result_limit });
      return {
        status: 'succeeded',
        errorCode: '',
        retry: false,
        providerVersion: policy.discovery.constants.keenable_research_version,
        results: items.map((item) => ({
          url: item.url,
          title: item.title,
          content: item.text,
          source_id: item.source_id,
          processing_version: item.processing_version,
          provider: item.provider,
        })),
      };
    } catch (error) {
      logSearchFailure('keenable', error, startedAt);
      return {
        status: 'failed',
        errorCode: 'provider_failed',
        retry: true,
        results: [],
      };
    }
  };
}
