import { setTimeout as delay } from 'node:timers/promises';
import type { CrawlRobotsHandling } from '@citeladder/contracts/site-health';

import { policy } from '../config.ts';
import { resolveSettingSpec, type SettingSource } from '../config/settings.ts';
import type { Database } from '../db/database.ts';
import {
  abortable,
  FetchError,
  fetchWebsite,
  type FetchOptions,
  type WebsiteFetcher,
} from '../safe-fetch.ts';
import { failureFacts, getLogger } from '../logging.ts';
import { widen } from '../widen.ts';
import { readRobots } from './robots-rules.ts';

const logger = getLogger('web_evidence.acquisition');

export function acquisitionSettings(env: SettingSource = process.env) {
  const spec = policy.site_health.settings;
  const number = (key: keyof typeof spec) => Number(resolveSettingSpec(spec[key], env));
  return {
    defaultDelay: number('default_crawl_delay_seconds'),
    maxDelay: number('max_crawl_delay_seconds'),
    robotsBytes: number('robots_max_decoded_bytes'),
    robotsTtl: number('robots_cache_ttl_seconds'),
    robotsAttempts: number('robots_transient_attempts'),
    robotsBackoff: number('robots_transient_backoff_seconds'),
    robotsAuthorities: number('robots_cache_max_authorities'),
    robotsCacheBytes: number('robots_cache_max_bytes'),
    robotsDeadline: number('robots_deadline_seconds'),
    robotsMaxRules: number('robots_max_rules'),
    robotsMaxGroups: number('robots_max_groups'),
    robotsMaxWildcards: number('robots_max_wildcards'),
    hostBooking: number('max_host_booking_seconds'),
    timeout: number('request_timeout_seconds'),
    redirects: number('max_redirects'),
  };
}
export type AcquisitionSettings = ReturnType<typeof acquisitionSettings>;
export async function authorizeAcquisition(db: Database, url: URL) {
  const labels = url.hostname.toLowerCase().replace(/\.$/u, '').split('.');
  const scopes = [
    '*',
    ...labels.slice(0, -1).map((_label, index) => labels.slice(index).join('.')),
  ];
  let blocked;
  try {
    blocked = await db
      .selectFrom('web_acquisition_controls')
      .select('domain')
      .where('domain', 'in', scopes)
      .where('blocked', '=', true)
      .limit(1)
      .executeTakeFirst();
  } catch (error) {
    logger.warning('web_acquisition_control_unreadable', failureFacts(error));
    throw Object.assign(new FetchError('acquisition_unavailable'), { cause: error });
  }
  if (blocked) throw new FetchError('acquisition_unavailable');
}

export function controlledFetcher(
  db: Database,
  fetcher: WebsiteFetcher = fetchWebsite,
): WebsiteFetcher {
  return (url, options) =>
    fetcher(url, {
      ...options,
      authorize: async (next) => {
        await options?.authorize?.(next);
        await authorizeAcquisition(db, next);
      },
    });
}
const CONTROL_CACHE_HOSTS = 1000;

export function cachedAcquisitionControl(db: Database, ttlSeconds: number) {
  const allowedUntil = new Map<string, number>();
  return async (url: URL) => {
    const host = url.hostname.toLowerCase();
    if ((allowedUntil.get(host) ?? 0) > performance.now()) return;
    await authorizeAcquisition(db, url);
    if (allowedUntil.size >= CONTROL_CACHE_HOSTS) allowedUntil.clear();
    allowedUntil.set(host, performance.now() + ttlSeconds * 1000);
  };
}
type HostState = {
  chain: Promise<void>;
  last: number;
  planned: number;
  booked: number;
  active: number;
  waiting: (() => void)[];
};

export class HostBusyError extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super('The host accepts no request yet');
    this.name = 'HostBusyError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type HostWait = Readonly<{ maxSeconds: number; maxNextSeconds: number }>;

export class HostPacer {
  readonly #hosts = new Map<string, HostState>();
  readonly #bookingMs: number;
  readonly concurrency: number;
  constructor(concurrency = 1, bookingSeconds = acquisitionSettings({}).hostBooking) {
    this.#bookingMs = bookingSeconds * 1000;
    this.concurrency = Math.max(1, concurrency);
  }
  #host(authority: string) {
    let state = this.#hosts.get(authority);
    if (!state) {
      state = {
        chain: Promise.resolve(),
        last: -Infinity,
        planned: -Infinity,
        booked: -Infinity,
        active: 0,
        waiting: [],
      };
      this.#hosts.set(authority, state);
    }
    return state;
  }
  coolDown(authority: string, seconds: number) {
    const state = this.#host(authority);
    state.last = Math.max(state.last, performance.now() + seconds * 1000);
  }
  #nextStart(state: HostState, seconds: number) {
    return Math.max(performance.now(), Math.max(state.last, state.planned) + seconds * 1000);
  }
  bookLongWait(authority: string, seconds: number, wait: HostWait) {
    const state = this.#host(authority);
    const start = this.#nextStart(state, seconds);
    const isNext = state.planned <= state.last && seconds <= wait.maxNextSeconds;
    const maxSeconds = isNext ? Math.max(wait.maxSeconds, seconds) : wait.maxSeconds;
    if (start - performance.now() <= maxSeconds * 1000) return;
    const full = state.booked - performance.now() > this.#bookingMs;
    const booked = full ? start : Math.max(start, state.booked);
    state.booked = booked + seconds * 1000;
    throw new HostBusyError((booked - performance.now()) / 1000);
  }
  async #acquire(state: HostState, signal?: AbortSignal) {
    signal?.throwIfAborted();
    while (state.active >= this.concurrency) {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', abort);
          resolve();
        };
        const abort = () => {
          const index = state.waiting.indexOf(wake);
          if (index >= 0) state.waiting.splice(index, 1);
          reject(signal!.reason);
        };
        state.waiting.push(wake);
        signal?.addEventListener('abort', abort, { once: true });
      }); // NOSONAR: wait for a slot, then re-check; waiters resume one at a time.
      if (signal?.aborted) {
        state.waiting.shift()?.();
        signal.throwIfAborted();
      }
    }
    state.active++;
  }
  async slot<T>(authority: string, seconds: number, send: () => Promise<T>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const state = this.#host(authority);
    state.planned = this.#nextStart(state, seconds);
    try {
      await this.#acquire(state, signal);
    } catch (error) {
      state.planned = Math.max(state.last, state.planned - seconds * 1000);
      throw error;
    }
    try {
      const previous = state.chain;
      let started!: () => void;
      state.chain = previous.then(
        () =>
          new Promise<void>((resolve) => {
            started = resolve;
          }),
      );
      await previous;
      try {
        signal?.throwIfAborted();
        const wait = () => state.last + seconds * 1000 - performance.now();
        while (wait() > 0) await delay(wait(), undefined, { signal }); // NOSONAR
        state.last = Math.max(state.last, performance.now());
      } finally {
        started();
      }
      return await send();
    } finally {
      state.active--;
      state.waiting.shift()?.();
      if (!state.active && !state.waiting.length) state.planned = state.last;
      const quietFrom = Math.max(state.last + seconds * 1000, state.booked);
      if (!state.active && !state.waiting.length && quietFrom < performance.now())
        this.#hosts.delete(authority);
    }
  }
}
const RULE_BYTES = 200;

function answerState(status: number) {
  const unavailable = status === 429 || status >= 500 || status === 0;
  const restricted = status === 401 || status === 403;
  const fetched = status >= 200 && status < 300;
  const readable = fetched || (status >= 400 && status < 500 && !unavailable && !restricted);
  return { unavailable, restricted, fetched, readable };
}

export const ROBOTS_RULES_LIMIT =
  policy.site_health.page_analysis.acquisition.error_codes.robots_rules_limit;

export function robotsPolicy(
  origin: string,
  status: number,
  body: string,
  settings: AcquisitionSettings = acquisitionSettings({}),
) {
  const { unavailable, restricted, fetched, readable } = answerState(status);
  const {
    rules: robots,
    groups,
    count,
  } = readRobots(origin, fetched ? body : '', {
    maxRules: settings.robotsMaxRules,
    maxGroups: settings.robotsMaxGroups,
    maxWildcards: settings.robotsMaxWildcards,
  });
  const declared = robots.getCrawlDelay(policy.web_fetch.user_agent);
  const seconds = declared === undefined ? settings.defaultDelay : Math.max(0, declared);
  const fetchable = readable && Number.isFinite(seconds) && seconds <= settings.maxDelay;
  const permits = (url: string) =>
    fetchable && robots.isAllowed(url, policy.web_fetch.user_agent) === true;
  return {
    status,
    body: fetched ? body : null,
    bytes: fetched ? 2 * body.length + count * RULE_BYTES : 0,
    unavailable,
    transient: unavailable,
    failure: widen<string | null>(
      robots.checks(policy.web_fetch.user_agent) ? null : ROBOTS_RULES_LIMIT,
    ),
    restricted,
    readable,
    delay: seconds,
    checks: (tokens: readonly string[]) => tokens.every((token) => robots.checks(token)),
    allows: (url: string, agent: string) =>
      !fetched || !body.trim() || robots.isAllowed(url, agent) !== false,
    matched: (tokens: string[]) => {
      if (tokens.some((token) => groups.has(token.toLowerCase()))) return 'specific_group' as const;
      return groups.has('*') ? ('wildcard_group' as const) : ('no_rules' as const);
    },
    sitemaps: robots.getSitemaps(),
    permits,
    excludes: (url: string) => robots.isAllowed(url, policy.web_fetch.user_agent) === false,
    admits: (url: string, handling: CrawlRobotsHandling) =>
      handling === 'ignore' ? fetchable : permits(url),
  };
}
export type RobotsPolicy = ReturnType<typeof robotsPolicy>;
export type RobotsChoice = (destination: URL) => CrawlRobotsHandling;
export const respectRobots: RobotsChoice = () => 'respect';

type CachedRobots = { expires: number; bytes: number; value: Promise<RobotsPolicy> };

export class PageAcquirer {
  readonly #cache = new Map<string, CachedRobots>();
  readonly #pacer: HostPacer;
  readonly authorize: (url: URL) => Promise<void>;
  readonly fetcher: WebsiteFetcher;
  readonly settings: ReturnType<typeof acquisitionSettings>;
  readonly floor: number;
  constructor(
    authorize: (url: URL) => Promise<void>,
    fetcher: WebsiteFetcher = fetchWebsite,
    settings = acquisitionSettings(),
    floor = settings.defaultDelay,
    concurrency = 1,
  ) {
    this.#pacer = new HostPacer(concurrency, settings.hostBooking);
    this.authorize = authorize;
    this.fetcher = fetcher;
    this.settings = settings;
    this.floor = floor;
  }
  cachedRobots(origin: string): Promise<RobotsPolicy> | null {
    const cached = this.#cache.get(origin);
    return cached && cached.expires > Date.now() ? cached.value : null;
  }
  async robots(origin: string, signal?: AbortSignal): Promise<RobotsPolicy> {
    signal?.throwIfAborted();
    const pending = this.cachedRobots(origin) ?? this.#lookUpRobots(origin);
    return signal ? abortable(pending, signal) : pending;
  }
  #lookUpRobots(origin: string) {
    const entry: CachedRobots = {
      expires: Date.now() + this.settings.robotsTtl * 1000,
      bytes: 0,
      value: this.#robots(origin, AbortSignal.timeout(this.settings.robotsDeadline * 1000)).then(
        (robots) => {
          if (this.#cache.get(origin) !== entry) return robots;
          if (robots.transient) this.#cache.delete(origin);
          else {
            entry.bytes = robots.bytes;
            this.#trimCache(origin);
          }
          return robots;
        },
      ),
    };
    this.#cache.set(origin, entry);
    this.#trimCache(origin);
    return entry.value;
  }
  #trimCache(kept: string) {
    const { robotsAuthorities, robotsCacheBytes } = this.settings;
    let bytes = 0;
    for (const entry of this.#cache.values()) bytes += entry.bytes;
    for (const [origin, entry] of this.#cache) {
      const crowded = robotsAuthorities > 0 && this.#cache.size > robotsAuthorities;
      if (!crowded && bytes <= robotsCacheBytes) return;
      if (origin === kept) continue;
      this.#cache.delete(origin);
      bytes -= entry.bytes;
    }
  }
  async #robots(origin: string, signal: AbortSignal, tried = 1): Promise<RobotsPolicy> {
    const robots = await this.#robotsAttempt(origin, signal);
    const backoff = this.settings.robotsBackoff * 1000 * 2 ** (tried - 1);
    if (!robots.transient || tried >= this.settings.robotsAttempts) return robots;
    await delay(backoff, undefined, { signal }).catch(() => undefined);
    return signal.aborted ? robots : this.#robots(origin, signal, tried + 1);
  }
  async #robotsAttempt(origin: string, signal: AbortSignal): Promise<RobotsPolicy> {
    const startedAt = performance.now();
    try {
      const result = await this.fetcher(`${origin}/robots.txt`, {
        maxBytes: this.settings.robotsBytes,
        timeoutSeconds: this.settings.timeout,
        redirects: this.settings.redirects,
        contentTypes: ['text/plain', 'text/html', 'application/octet-stream', ''],
        authorize: this.authorize,
        signal,
        gate: (url, send, hop) => this.#pacer.slot(url.origin, this.floor, send, hop),
      });
      return robotsPolicy(origin, result.status, result.body.toString('utf8'), this.settings);
    } catch (error) {
      const facts = failureFacts(error);
      logger.info('robots_fetch_failed', {
        ...facts,
        elapsed_ms: Math.round(performance.now() - startedAt),
      });
      const transient = !(error instanceof FetchError) || error.code === 'dns_resolution_failed';
      const failure = facts.error_code ?? facts.error_class;
      return { ...robotsPolicy(origin, 0, '', this.settings), transient, failure };
    }
  }
  coolDown(origin: string, seconds: number) {
    this.#pacer.coolDown(origin, seconds);
  }
  fetch(
    url: string,
    options: Omit<FetchOptions, 'gate' | 'authorize'> & {
      admit?: (url: URL) => void;
      robots?: RobotsChoice;
      hostWait?: HostWait;
    },
  ) {
    const { admit, robots: handling = respectRobots, hostWait, ...rest } = options;
    let sent = false;
    return this.fetcher(url, {
      ...rest,
      authorize: admit
        ? async (destination) => {
            admit(destination);
            await this.authorize(destination);
          }
        : this.authorize,
      gate: async (destination, send, signal) => {
        admit?.(destination);
        const robots = await this.robots(destination.origin, signal);
        if (!robots.admits(destination.href, handling(destination)))
          throw new FetchError(
            robots.unavailable || robots.failure ? 'robots_unavailable' : 'robots_disallowed',
          );
        const pace = Math.max(this.floor, robots.delay);
        if (hostWait && !sent) this.#pacer.bookLongWait(destination.origin, pace, hostWait);
        sent = true;
        return this.#pacer.slot(destination.origin, pace, send, signal);
      },
    });
  }
}
