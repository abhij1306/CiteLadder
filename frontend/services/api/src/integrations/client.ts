import { retryAfterSeconds } from '@citeladder/contracts/retry-after';
import { z } from 'zod';

import { interactiveExecution } from '../config/execution.ts';
import type { SettingSource } from '../config/settings.ts';
import {
  codes,
  endpoints,
  integrationPolicy,
  integrationSecrets,
  integrationSettings,
  pageRows,
} from './config.ts';
import type { Dataset, IntegrationProvider, IntegrationTransport } from './config.ts';
import { getLogger } from '../logging.ts';
import { freeCallRetryStatus } from '../models/http.ts';
import {
  bodyFailure,
  boundedJson,
  discardBody,
  reportUnreadable,
  ProviderResponseTooLargeError,
} from '../providers/response.ts';

const logger = getLogger('api.integrations.client');

export class IntegrationError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfter: number | null;
  readonly httpStatus: number | null;

  constructor(
    code: string,
    message: string,
    retryable = false,
    retryAfter: number | null = null,
    httpStatus: number | null = null,
  ) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.retryAfter = retryAfter;
    this.httpStatus = httpStatus;
  }
}

const object = z.record(z.string(), z.unknown());
const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
  expires_in: z.union([z.number(), z.string()]).optional(),
});
export type TokenBundle = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number | null;
  scopes: string[];
};
export type ProviderProperty = { property_ref: string; label: string };
const merchantAccountsSchema = z.object({
  accounts: z
    .array(z.object({ accountId: z.string(), accountName: z.string().optional() }))
    .optional(),
  nextPageToken: z.string().optional(),
});
export type ImportPage = { payload: Record<string, unknown>; rawRowCount: number };
export type IntegrationIO = { fetch: typeof fetch; sleep: (milliseconds: number) => Promise<void> };
function providerValue<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw malformed();
  return parsed.data;
}
const malformed = () =>
  new IntegrationError(codes.ERROR_PROVIDER_API, 'Malformed integration provider response');
type Payload = Record<string, unknown>;
const GSC_ROWS = { list: 'rows', beside: ['responseAggregationType', 'metadata'] };
const GA4_ROWS = {
  list: 'rows',
  beside: ['kind', 'metadata', 'rowCount', 'dimensionHeaders', 'metricHeaders', 'propertyQuota'],
};
function listOf(payload: Payload, { list, beside = [] }: { list: string; beside?: string[] }) {
  const names = Object.keys(payload);
  if (names.length && !names.some((name) => name === list || beside.includes(name)))
    throw malformed();
  if (payload.error) throw malformed();
  return payload[list] ?? [];
}
function readable(source: IntegrationProvider, { value, key }: { value: unknown; key: string }) {
  const entries = providerValue(z.array(z.unknown()), value);
  const read = entries.flatMap((entry) => {
    const parsed = object.safeParse(entry);
    return parsed.success && typeof parsed.data[key] === 'string' ? [parsed.data] : [];
  });
  reportUnreadable(source, { received: entries.length, read: read.length });
  if (entries.length && !read.length) throw malformed();
  return read;
}
const defaultIO: IntegrationIO = {
  fetch: (...args) => fetch(...args),
  sleep: (milliseconds) =>
    new Promise((resolve) => {
      setTimeout(() => resolve(), milliseconds);
    }),
};

function approvedIntegrationUrl(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (url.port && url.port !== '443') ||
    !endpoints.INTEGRATION_APPROVED_ENDPOINT_HOSTS.includes(url.hostname)
  ) {
    throw new IntegrationError(codes.ERROR_UNAPPROVED_ENDPOINT, 'Unapproved integration endpoint');
  }
  return url;
}

function statusError(status: number, retryAfter: string | null, quota = false): IntegrationError {
  let code = codes.ERROR_PROVIDER_API;
  if (status === 429 || quota) code = codes.ERROR_RATE_LIMITED;
  else if (status === 401) code = codes.ERROR_GRANT_AUTH_FAILED;
  else if (status === 403) code = codes.ERROR_PROPERTY_NOT_ACCESSIBLE;
  return new IntegrationError(
    code,
    `Integration provider returned HTTP ${status}`,
    quota || freeCallRetryStatus(status),
    retryAfterSeconds(retryAfter) ?? null,
    status,
  );
}

const oauthErrorSchema = z.object({ error: z.string() });

async function refusedAs(response: Response, reason: string): Promise<boolean> {
  try {
    const parsed = oauthErrorSchema.safeParse(await response.json());
    return parsed.success && parsed.data.error === reason;
  } catch {
    return false;
  }
}

const quotaErrorSchema = z.object({
  error: z.object({
    status: z.string().optional(),
    errors: z.array(z.object({ reason: z.string().optional() })).optional(),
    details: z.array(z.object({ reason: z.string().optional() })).optional(),
  }),
});

async function quotaRefusal(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  const body = await boundedJson(response, integrationPolicy.error_body_max_bytes).catch(
    () => null,
  );
  const error = quotaErrorSchema.safeParse(body).data?.error;
  return [
    error?.status,
    ...[...(error?.errors ?? []), ...(error?.details ?? [])].map((item) => item.reason),
  ].some(
    (reason) => reason !== undefined && integrationPolicy.quota_refusal_reasons.includes(reason),
  );
}

export function providerNumber(raw: unknown): number | null {
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  if (typeof raw === 'string' && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(raw.trim()))
    return null;
  const value = Number(raw);
  return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : null;
}

export class IntegrationClient {
  readonly settings;
  readonly secrets;
  readonly io;
  readonly #lastRequest = new Map<string, number>();

  constructor(env: SettingSource = process.env, io: IntegrationIO = defaultIO) {
    this.settings = integrationSettings(env);
    this.secrets = integrationSecrets(env);
    this.io = io;
  }

  async #request(
    url: string | URL,
    init: RequestInit,
    pace?: IntegrationProvider,
  ): Promise<Response> {
    const approved = approvedIntegrationUrl(String(url));
    if (pace) {
      const interval = 60_000 / this.settings[`${pace}_requests_per_minute`];
      const delay = (this.#lastRequest.get(pace) ?? -Infinity) + interval - Date.now();
      if (delay > 0) await this.io.sleep(delay);
      this.#lastRequest.set(pace, Date.now());
    }
    const timeout = AbortSignal.timeout(this.settings.sync_request_timeout_seconds * 1000);
    try {
      const response = await this.io.fetch(approved, {
        ...init,
        redirect: 'error',
        signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
      });
      if (response.status !== 200)
        logger.warning('integration_provider_status', {
          host: approved.hostname,
          path: approved.pathname,
          status: response.status,
        });
      return response;
    } catch (error) {
      logger.warning('integration_provider_request_failed', {
        host: approved.hostname,
        path: approved.pathname,
        error_name: error instanceof Error ? error.name : typeof error,
      });
      throw new IntegrationError(
        codes.ERROR_PROVIDER_API,
        'Integration provider request failed',
        true,
      );
    }
  }

  async #json(response: Response): Promise<Record<string, unknown>> {
    if (response.status !== 200) {
      const quota = await quotaRefusal(response);
      discardBody(response);
      throw statusError(response.status, response.headers.get('retry-after'), quota);
    }
    try {
      return object.parse(await boundedJson(response, this.settings.max_response_bytes));
    } catch (error) {
      if (error instanceof ProviderResponseTooLargeError)
        throw new IntegrationError(
          'payload_too_large',
          'Integration response exceeds the configured payload limit',
        );
      if (!(error instanceof z.ZodError)) {
        logger.warning('integration_provider_unreadable', { reason: bodyFailure(error) });
        throw new IntegrationError(
          codes.ERROR_PROVIDER_API,
          'Integration provider response was incomplete',
          true,
        );
      }
      logger.warning('integration_provider_malformed', {
        content_type: response.headers.get('content-type') ?? '',
      });
      throw new IntegrationError(
        codes.ERROR_PROVIDER_API,
        'Malformed integration provider response',
      );
    }
  }

  async token(
    transport: IntegrationTransport,
    form: Record<string, string>,
    requested: readonly string[] = endpoints.INTEGRATION_OAUTH_SCOPES[transport],
  ): Promise<TokenBundle> {
    const credential = this.secrets.credentials[transport];
    if (!credential.id || !credential.secret) {
      throw new IntegrationError(
        codes.ERROR_OAUTH_NOT_CONFIGURED,
        'Integration OAuth is not configured',
      );
    }
    const response = await this.#request(endpoints.INTEGRATION_OAUTH_TOKEN_URLS[transport], {
      method: 'POST',
      body: new URLSearchParams({
        ...form,
        client_id: credential.id,
        client_secret: credential.secret,
      }),
    });
    if (
      form.grant_type === 'refresh_token' &&
      response.status === 400 &&
      (await refusedAs(response, 'invalid_grant'))
    )
      throw new IntegrationError(
        codes.ERROR_GRANT_AUTH_FAILED,
        'Integration refresh token was refused',
        false,
        null,
        400,
      );
    const parsed = tokenSchema.safeParse(await this.#json(response));
    if (!parsed.success)
      throw new IntegrationError(codes.ERROR_PROVIDER_API, 'Malformed OAuth token response');
    const expiry = providerNumber(parsed.data.expires_in);
    const scopes = parsed.data.scope?.trim().split(/\s+/u).filter(Boolean) ?? [];
    return {
      accessToken: parsed.data.access_token,
      refreshToken: parsed.data.refresh_token || form.refresh_token || '',
      expiresIn: expiry !== null && expiry >= 0 ? Math.trunc(expiry) : null,
      scopes: scopes.length || form.grant_type === 'refresh_token' ? scopes : [...requested],
    };
  }

  async revoke(transport: IntegrationTransport, token: string): Promise<void> {
    const url = endpoints.INTEGRATION_OAUTH_REVOKE_URLS[transport];
    if (!url) return;
    const response = await this.#request(url, {
      method: 'POST',
      body: new URLSearchParams({ token }),
    });
    if (response.status === 400 && (await refusedAs(response, 'invalid_token'))) return;
    if (response.status !== 200)
      throw statusError(response.status, response.headers.get('retry-after'));
  }

  properties(provider: IntegrationProvider, token: string): Promise<ProviderProperty[]> {
    const init = {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(interactiveExecution.propertyListSeconds * 1000),
    };
    if (provider === 'gsc') return this.#gscProperties(init);
    if (provider === 'bing') return this.#bingProperties(init);
    if (provider === 'merchant_center') return this.#merchantAccounts(init);
    return this.#ga4Properties(init);
  }

  async #merchantAccounts(init: RequestInit): Promise<ProviderProperty[]> {
    const accounts: ProviderProperty[] = [];
    let pageToken = '';
    for (let page = 0; page < endpoints.MERCHANT_ACCOUNTS_MAX_PAGES; page++) {
      const url = new URL(endpoints.MERCHANT_API_BASE_URL + endpoints.MERCHANT_ACCOUNTS_PATH);
      url.searchParams.set('pageSize', String(endpoints.MERCHANT_ACCOUNTS_PAGE_SIZE));
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const reply = await this.#json(await this.#request(url, init, 'merchant_center'));
      listOf(reply, { list: 'accounts', beside: ['nextPageToken'] });
      const payload = providerValue(merchantAccountsSchema, reply);
      for (const account of payload.accounts ?? [])
        if (/^\d+$/u.test(account.accountId))
          accounts.push({
            property_ref: account.accountId,
            label: account.accountName
              ? `${account.accountName} (${account.accountId})`
              : account.accountId,
          });
      if (!payload.nextPageToken || payload.nextPageToken === pageToken) return accounts;
      pageToken = payload.nextPageToken;
    }
    throw new IntegrationError(
      codes.ERROR_PROVIDER_API,
      'Merchant Center account discovery exceeded its page bound',
    );
  }

  async merchantProducts(
    token: string,
    account: string,
    pageToken: string,
  ): Promise<{ payload: Record<string, unknown>; nextPageToken: string }> {
    const url = new URL(
      endpoints.MERCHANT_API_BASE_URL +
        endpoints.MERCHANT_PRODUCTS_PATH.replace('{account}', encodeURIComponent(account)),
    );
    url.searchParams.set('pageSize', String(endpoints.MERCHANT_PRODUCTS_PAGE_SIZE));
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const payload = await this.#json(
      await this.#request(
        url,
        { headers: { authorization: `Bearer ${token}` } },
        'merchant_center',
      ),
    );
    listOf(payload, { list: 'products', beside: ['nextPageToken'] });
    return { payload, nextPageToken: providerValue(z.string(), payload.nextPageToken ?? '') };
  }

  async #gscProperties(init: RequestInit): Promise<ProviderProperty[]> {
    const payload = await this.#json(
      await this.#request(endpoints.GSC_API_BASE_URL + endpoints.GSC_SITES_PATH, init, 'gsc'),
    );
    return readable('gsc', {
      value: listOf(payload, { list: 'siteEntry' }),
      key: 'siteUrl',
    }).flatMap((entry) =>
      typeof entry.siteUrl === 'string' &&
      entry.siteUrl.trim() &&
      entry.permissionLevel !== endpoints.GSC_PERMISSION_UNVERIFIED
        ? [{ property_ref: entry.siteUrl, label: entry.siteUrl }]
        : [],
    );
  }

  async #bingProperties(init: RequestInit): Promise<ProviderProperty[]> {
    const payload = await this.#json(
      await this.#request(
        endpoints.BING_API_BASE_URL +
          endpoints.BING_API_JSON_ROOT +
          endpoints.BING_SITES_PROBE_METHOD,
        init,
        'bing',
      ),
    );
    return readable('bing', { value: payload.d, key: 'Url' }).flatMap((entry) =>
      typeof entry.Url === 'string' && entry.Url.trim() && entry.IsVerified !== false
        ? [{ property_ref: entry.Url, label: entry.Url }]
        : [],
    );
  }

  async #ga4Properties(init: RequestInit): Promise<ProviderProperty[]> {
    const properties = new Map<string, ProviderProperty>();
    let pageToken = '';
    const seen = new Set<string>();
    for (let page = 0; page < endpoints.GA4_ACCOUNT_SUMMARIES_MAX_PAGES; page++) {
      const url = new URL(endpoints.GA4_ADMIN_API_BASE_URL + endpoints.GA4_ACCOUNT_SUMMARIES_PATH);
      url.searchParams.set('pageSize', String(endpoints.GA4_ACCOUNT_SUMMARIES_PAGE_SIZE));
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const payload = await this.#json(await this.#request(url, init, 'ga4'));
      collectGa4Properties(payload, properties);
      pageToken = providerValue(z.string(), payload.nextPageToken ?? '');
      if (!pageToken) return [...properties.values()];
      if (seen.has(pageToken)) break;
      seen.add(pageToken);
    }
    throw new IntegrationError(
      codes.ERROR_PROVIDER_API,
      'GA4 property discovery exceeded its page bound',
    );
  }

  async page(
    provider: IntegrationProvider,
    token: string,
    property: string,
    template: Dataset,
    start: string,
    end: string,
    offset: number,
  ): Promise<ImportPage> {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const size = pageRows(this.settings, template);
    if (provider === 'gsc') {
      const url =
        endpoints.GSC_API_BASE_URL +
        endpoints.GSC_SEARCH_ANALYTICS_PATH.replace('{property_ref}', encodeURIComponent(property));
      const payload = await this.#json(
        await this.#request(
          url,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              startDate: start,
              endDate: end,
              dimensions: template.dimensions,
              rowLimit: size,
              startRow: offset,
            }),
          },
          provider,
        ),
      );
      const rows = providerValue(z.array(z.unknown()), listOf(payload, GSC_ROWS));
      return { payload, rawRowCount: rows.length };
    }
    if (provider === 'ga4') {
      const url =
        endpoints.GA4_API_BASE_URL +
        endpoints.GA4_RUN_REPORT_PATH.replace(
          '{property_ref}',
          encodeURIComponent(property.replace(/^properties\//u, '')),
        );
      const response = await this.#request(
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            dateRanges: [{ startDate: start, endDate: end }],
            dimensions: template.dimensions.map((name) => ({ name })),
            metrics: template.metrics.map((name) => ({ name })),
            orderBys: [{ metric: { metricName: template.metrics[0] }, desc: true }],
            limit: size,
            offset,
          }),
        },
        provider,
      );
      if (response.status === 400 && template.dataset === 'ga4_item_source_medium_daily') {
        const payload: unknown = await response
          .clone()
          .json()
          .catch(() => null);
        const parsed = z.object({ error: z.object({ message: z.string() }) }).safeParse(payload);
        if (
          parsed.success &&
          integrationPolicy.ga4_incompatible_markers.some((marker) =>
            parsed.data.error.message.toLowerCase().includes(marker),
          )
        ) {
          throw new IntegrationError(
            codes.ERROR_GA4_DIMENSION_INCOMPATIBLE,
            'GA4 item attribution dimensions are incompatible',
          );
        }
      }
      const payload = await this.#json(response);
      const raw = providerValue(z.array(z.unknown()), listOf(payload, GA4_ROWS));
      return { payload, rawRowCount: raw.length };
    }
    if (offset > 0) return { payload: { rows: [] }, rawRowCount: 0 };
    const url = new URL(
      endpoints.BING_API_BASE_URL + endpoints.BING_API_JSON_ROOT + template.api_method,
    );
    url.searchParams.set('siteUrl', property);
    const payload = await this.#json(await this.#request(url, { headers }, provider));
    if (payload.error) throw malformed();
    const raw = providerValue(z.array(z.unknown()), payload.d);
    return {
      payload: { ...payload, rows: raw.flatMap((row) => normalizeBing(row, template)) },
      rawRowCount: raw.length,
    };
  }
}

function collectGa4Properties(
  payload: Record<string, unknown>,
  properties: Map<string, ProviderProperty>,
): void {
  for (const account of providerValue(
    z.array(object),
    listOf(payload, { list: 'accountSummaries', beside: ['nextPageToken'] }),
  )) {
    for (const property of readable('ga4', {
      value: account.propertySummaries ?? [],
      key: 'property',
    })) {
      const ref =
        typeof property.property === 'string'
          ? property.property.replace(/^properties\//u, '')
          : '';
      if (!/^\d+$/u.test(ref)) continue;
      const labels = [account.displayName, property.displayName].filter(
        (value): value is string => typeof value === 'string' && !!value,
      );
      properties.set(ref, { property_ref: ref, label: labels.join(' / ') || ref });
    }
  }
}

function normalizeBing(raw: unknown, template: Dataset): Record<string, unknown>[] {
  const parsed = object.safeParse(raw);
  if (
    !parsed.success ||
    typeof parsed.data.Query !== 'string' ||
    typeof parsed.data.Date !== 'string'
  )
    return [];
  const match = /^\/Date\((\d+)(?:[+-]\d{4})?\)\/$/u.exec(parsed.data.Date);
  if (!match) return [];
  const date = new Date(Number(match[1]));
  if (!Number.isFinite(date.getTime())) return [];
  const fields = Object.fromEntries(
    Object.entries(parsed.data).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const metrics = template.metrics.map((name) => providerNumber(fields[name]));
  if (metrics.some((value) => value === null || value < 0 || !Number.isInteger(value))) return [];
  return [
    {
      keys: [parsed.data.Query, date.toISOString().slice(0, 10)],
      ...Object.fromEntries(template.metrics.map((name, index) => [name, metrics[index]])),
    },
  ];
}
