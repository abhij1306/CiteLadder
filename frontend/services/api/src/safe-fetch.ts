import { lookup, Resolver } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

import ipaddr from 'ipaddr.js';

import { siteDomain } from './analysis/domains.ts';
import { policy } from './config.ts';
import { isNonEmpty } from './lists.ts';
import { failureFacts, getLogger } from './logging.ts';

export class FetchError extends Error {
  readonly code: string;
  readonly status: number | null;
  constructor(code: string, refused?: { status: number; contentType: string }) {
    super(refused ? `${code}: ${refused.contentType || 'no content type'}` : code);
    this.code = code;
    this.status = refused?.status ?? null;
  }
}
export type FetchOptions = {
  maxBytes: number;
  timeoutSeconds: number;
  deadlineSeconds?: number;
  redirects: number;
  contentTypes: readonly string[];
  domain?: string;
  signal?: AbortSignal;
  maxDecodedBytes?: number;
  gate?: <T>(url: URL, send: () => Promise<T>, signal: AbortSignal) => Promise<T>;
  authorize?: (url: URL) => Promise<void>;
  headerNames?: readonly string[];
  onCall?: (call: FetchCall) => void;
};
export type FetchCall = {
  url: string;
  status: number | null;
  error: unknown;
  wireBytes: number | null;
  decodedBytes: number | null;
  ttfbMs: number | null;
  latencyMs: number;
};
export type FetchedPage = {
  url: string;
  status: number;
  contentType: string;
  body: Buffer;
  charset?: string;
  headers?: Record<string, string>;
  redirects?: string[];
  redirectChain?: { from: string; to: string; status: number }[];
  httpVersion?: string;
  wireBytes?: number;
  ttfbMs?: number;
};
type TransportResult = {
  status: number;
  location: string | undefined;
  type: string;
  body: Buffer;
  charset?: string;
  headers?: Record<string, string>;
  httpVersion?: string;
  wireBytes?: number;
  ttfbMs?: number;
};
export const EVIDENCE_HEADERS = [
  'content-type',
  'content-length',
  'content-encoding',
  'x-robots-tag',
  'link',
  'last-modified',
  'strict-transport-security',
];
const LINE_SCOPED_HEADERS = new Set(['x-robots-tag']);
export type WebsiteFetcher = (url: string, options: FetchOptions) => Promise<FetchedPage>;
type Address = { address: string; family: number };
type Dns = (host: string, signal: AbortSignal) => Promise<readonly Address[]>;

export function publicUrl(value: string, base?: string): URL {
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new FetchError('invalid_url');
  }
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const hostname = url.hostname.replace(/\.$/u, '');
  const bounds = policy.audits.url_identity;
  if (
    !policy.web_fetch.schemes.includes(url.protocol.slice(0, -1)) ||
    !policy.web_fetch.ports.includes(port) ||
    url.username ||
    url.password ||
    !url.hostname ||
    hostname.length > bounds.max_dns_hostname_chars ||
    hostname
      .split('.')
      .some((label) => !label.length || label.length > bounds.max_dns_label_chars) ||
    url.href.length > 1024
  )
    throw new FetchError('invalid_url');
  url.hash = '';
  return url;
}
export function websiteIdentity(value: string) {
  const url = publicUrl(value.includes('://') ? value.trim() : `https://${value.trim()}`);
  const domain = siteDomain(url.hostname);
  if (!domain || isIP(url.hostname.replaceAll(/[[\]]/gu, ''))) throw new FetchError('invalid_url');
  return { url: url.href, domain };
}

const SPECIAL_PURPOSE_IPV4 = [
  '192.0.0.0/24', // NOSONAR
  '192.0.2.0/24',
  '198.51.100.0/24',
  '203.0.113.0/24',
];

export function validateAddress(address: string): void {
  if (!ipaddr.isValid(address)) throw new FetchError('ssrf_blocked');
  const ip = ipaddr.process(address);
  if (ip.range() !== 'unicast') throw new FetchError('ssrf_blocked');
  if (
    ip.kind() === 'ipv4' &&
    SPECIAL_PURPOSE_IPV4.some((range) => ip.match(ipaddr.parseCIDR(range) as [ipaddr.IPv4, number]))
  )
    throw new FetchError('ssrf_blocked');
}

export function decodedBody(body: Buffer, encoding: string, maxBytes: number): Buffer {
  let decoded: Buffer;
  try {
    const options = { maxOutputLength: maxBytes };
    switch (encoding.trim().toLowerCase()) {
      case '':
      case 'identity':
        decoded = body;
        break;
      case 'gzip':
        decoded = gunzipSync(body, options);
        break;
      case 'deflate':
        decoded = inflateSync(body, options);
        break;
      case 'br':
        decoded = brotliDecompressSync(body, options);
        break;
      default:
        throw new FetchError('content_encoding');
    }
  } catch (error) {
    if (error instanceof FetchError) throw error;
    throw new FetchError('response_too_large');
  }
  if (decoded.length > maxBytes) throw new FetchError('response_too_large');
  return decoded;
}

export async function pinnedRequest(
  url: URL,
  target: { address: string; family: number },
  options: FetchOptions,
  signal: AbortSignal,
) {
  const started = performance.now();
  return new Promise<TransportResult>((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        agent: false,
        family: target.family,
        signal,
        headers: {
          'user-agent': policy.web_fetch.user_agent,
          accept: options.contentTypes.includes('*') ? '*/*' : options.contentTypes.join(', '),
          'accept-encoding': 'gzip, deflate, br',
        },
        lookup: (_host, _options, callback) => callback(null, target.address, target.family),
      },
      (response) => {
        response.on('error', reject);
        const ttfbMs = Math.round(performance.now() - started);
        const status = response.statusCode ?? 0;
        const type = String(response.headers['content-type'] ?? '')
          .split(';')[0]!
          .trim()
          .toLowerCase();
        if (status >= 300 && status < 400 && response.headers.location) {
          response.destroy();
          resolve({
            status,
            location: response.headers.location,
            type,
            body: Buffer.alloc(0),
            httpVersion: response.httpVersion,
            ttfbMs,
          });
          return;
        }
        const acceptable =
          options.contentTypes.includes(type) || options.contentTypes.includes('*');
        if (status >= 200 && status < 300 && !acceptable) {
          response.destroy(new FetchError('content_type', { status, contentType: type }));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > options.maxBytes) {
            response.destroy(new FetchError('response_too_large'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          try {
            resolve({
              status,
              location: undefined,
              type,
              httpVersion: response.httpVersion,
              wireBytes: bytes,
              ttfbMs,
              body: decodedBody(
                Buffer.concat(chunks),
                String(response.headers['content-encoding'] ?? ''),
                options.maxDecodedBytes ?? options.maxBytes,
              ),
              charset:
                /charset\s*=\s*["']?([^;"'\s]+)/iu.exec(
                  String(response.headers['content-type'] ?? ''),
                )?.[1] ?? '',
              headers: Object.fromEntries(
                (options.headerNames ?? EVIDENCE_HEADERS).flatMap((key) => {
                  const lines = response.headersDistinct[key];
                  if (LINE_SCOPED_HEADERS.has(key) && lines) return [[key, lines.join('\n')]];
                  return typeof response.headers[key] === 'string'
                    ? [[key, response.headers[key]]]
                    : [];
                }),
              ),
            });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on('error', reject);
    request.on('upgrade', (_response, socket) => {
      socket.destroy();
      reject(new FetchError('unexpected_upgrade'));
    });
    request.on('close', () =>
      setImmediate(reject, new Error('Connection closed without a response')),
    );
    request.end();
  });
}

type DirectBounds = { timeout: number; tries: number };
type NameServices = {
  direct: (bounds: DirectBounds) => Pick<Resolver, 'resolve4' | 'resolve6' | 'cancel'>;
  system: (host: string) => Promise<Address[]>;
};

const {
  dns_timeout_ms: dnsTimeout,
  dns_tries: dnsTries,
  dns_first_answer_ms: firstAnswerTimeout,
  dns_system_lookups: systemLookups,
} = policy.web_fetch;
const log = getLogger('app.website_dns');
const nameServices: NameServices = {
  direct: (bounds) => new Resolver(bounds),
  system: (host) => lookup(host, { all: true, order: 'ipv4first' }),
};

function boundedLookup(system: NameServices['system']): Dns {
  let running = 0;
  let waiting: (() => void)[] = [];
  const release = () => {
    running--;
    const woken = waiting;
    waiting = [];
    for (const wake of woken) wake();
  };
  return async (host, signal) => {
    while (running >= systemLookups)
      await abortable(
        new Promise<void>((wake) => {
          waiting.push(wake);
        }),
        signal,
      );
    signal.throwIfAborted();
    running++;
    return abortable(system(host).finally(release), signal);
  };
}

const REFUSED_WITHOUT_ASKING = /\.onion\.?$/iu;

async function queryDirectly(
  host: string,
  signal: AbortSignal,
  resolver: ReturnType<NameServices['direct']>,
) {
  const cancel = () => resolver.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const answers = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    signal.throwIfAborted();
    const addresses = answers.flatMap((answer, index) =>
      answer.status === 'fulfilled'
        ? answer.value.map((address) => ({ address, family: index === 0 ? 4 : 6 }))
        : [],
    );
    const reasons = answers.flatMap((answer) =>
      answer.status === 'rejected' ? [answer.reason] : [],
    );
    const codes = reasons.map((reason) => failureFacts(reason).error_code);
    const missing = codes.includes('ENOTFOUND') && !REFUSED_WITHOUT_ASKING.test(host);
    return {
      addresses,
      answered: reasons.length < answers.length || missing || codes.includes('ENODATA'),
      failure: reasons.find((_reason, index) => codes[index] !== 'ENODATA') ?? reasons[0],
    };
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export function createAddressResolver(services: NameServices = nameServices): Dns {
  let serversAnswer = false;
  let warned = false;
  const standIn = boundedLookup(services.system);
  const query = async (host: string, signal: AbortSignal, bounds: DirectBounds) => {
    const result = await queryDirectly(host, signal, services.direct(bounds));
    serversAnswer ||= result.answered;
    return result;
  };
  return async (host, signal) => {
    signal.throwIfAborted();
    if (!serversAnswer) {
      const first = await query(host, signal, { timeout: firstAnswerTimeout, tries: 1 });
      if (first.addresses.length) return first.addresses;
      if (!serversAnswer) {
        if (!warned) log.warning('website_dns.system_lookup_used', failureFacts(first.failure));
        warned = true;
        return standIn(host, signal);
      }
    }
    const { addresses, failure } = await query(host, signal, {
      timeout: dnsTimeout,
      tries: dnsTries,
    });
    if (addresses.length) return addresses;
    if (failureFacts(failure).error_code === 'ECONNREFUSED') return services.system(host);
    if (failure) throw failure;
    return addresses;
  };
}
export const resolveAddresses = createAddressResolver();

export function createWebsiteFetcher(
  dns: Dns = resolveAddresses,
  send = pinnedRequest,
): WebsiteFetcher {
  return async (value, options) => {
    const deadlineSeconds =
      options.deadlineSeconds ??
      (options.gate ? policy.web_fetch.deadline_seconds : options.timeoutSeconds);
    const timeout = AbortSignal.timeout(deadlineSeconds * 1000);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    let url = publicUrl(value);
    const redirects: string[] = [];
    const redirectChain: { from: string; to: string; status: number }[] = [];
    for (let hop = 0; hop <= options.redirects; hop++) {
      signal.throwIfAborted();
      if (options.domain && siteDomain(url.hostname) !== options.domain)
        throw new FetchError('out_of_scope');
      const sendHop = async () => {
        const hopSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(options.timeoutSeconds * 1000),
        ]);
        await options.authorize?.(url);
        hopSignal.throwIfAborted();
        const host = url.hostname.replaceAll(/[[\]]/gu, '');
        const addresses = isIP(host)
          ? [{ address: host, family: isIP(host) }]
          : await abortable(dns(host, hopSignal), hopSignal);
        if (!isNonEmpty(addresses)) throw new FetchError('dns_resolution_failed');
        for (const target of addresses) validateAddress(target.address);
        const started = performance.now();
        try {
          const response = await abortable(send(url, addresses[0], options, hopSignal), hopSignal);
          options.onCall?.({
            url: url.href,
            status: response.status,
            error: null,
            wireBytes: response.wireBytes ?? null,
            decodedBytes: response.location ? null : response.body.length,
            ttfbMs: response.ttfbMs ?? null,
            latencyMs: Math.round(performance.now() - started),
          });
          return response;
        } catch (error) {
          options.onCall?.({
            url: url.href,
            status: error instanceof FetchError ? error.status : null,
            error,
            wireBytes: null,
            decodedBytes: null,
            ttfbMs: null,
            latencyMs: Math.round(performance.now() - started),
          });
          throw error;
        }
      };
      const result = await abortable(
        options.gate ? options.gate(url, sendHop, signal) : sendHop(),
        signal,
      );
      if (!result.location)
        return {
          url: url.href,
          status: result.status,
          contentType: result.type,
          body: result.body,
          charset: result.charset,
          headers: result.headers,
          redirects,
          redirectChain,
          httpVersion: result.httpVersion,
          wireBytes: result.wireBytes,
          ttfbMs: result.ttfbMs,
        };
      const from = url.href;
      url = publicUrl(result.location, url.href);
      redirects.push(url.href);
      redirectChain.push({ from, to: url.href, status: result.status });
    }
    throw new FetchError('redirect_limit');
  };
}
export async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    if (signal.aborted) aborted();
    signal.addEventListener('abort', aborted, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}
export const fetchWebsite = createWebsiteFetcher();
