import { createHash } from 'node:crypto';
import notion from './fixtures/connectors/notion-mcp.json' with { type: 'json' };
import type { ConnectorFetch } from '../src/connectors/http.ts';
import { abortable } from '../src/safe-fetch.ts';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

export type Recorded = Readonly<{
  protected_resource: { resource: string };
  authorization_server: {
    issuer: string;
    token_endpoint: string;
    registration_endpoint?: string;
    revocation_endpoint?: string;
  };
  registration: { client_id: string; client_secret?: string };
  token_type?: string;
  mcp_url?: string;
  initialize: unknown;
  tools: unknown[];
  results: Record<string, unknown>;
}>;

const wellKnown = (name: string, base: string) => {
  const url = new URL(base);
  return `${url.origin}/.well-known/${name}${url.pathname.replace(/\/$/u, '')}`;
};

export class RecordedServer {
  readonly recorded: Recorded;
  readonly registrations: Record<string, unknown>[] = [];
  readonly calls: { method: string; path: string; body: string }[] = [];
  readonly challenges = new Map<string, string>();
  readonly valid = new Set<string>();
  refreshes = 0;
  clientSecret: string | null;
  refuseRefresh = false;
  issued = 0;
  rejectNext = false;
  rejectAll = false;
  failToolList = false;
  toolListing: Promise<void> = Promise.resolve();
  answerTool: (() => Response | Promise<Response>) | null = null;
  readonly revoked: string[] = [];
  readonly toolCalls: { name: string; arguments: unknown }[] = [];
  constructor(recorded: Recorded) {
    this.recorded = recorded;
    this.clientSecret = recorded.registration.client_secret ?? null;
  }
  readonly fetch: ConnectorFetch = async (url, init) => {
    if (typeof init.body === 'string' && init.body.includes('"tools/list"'))
      await this.heard(this.toolListing, init.signal);
    const { origin, pathname } = new URL(url);
    const at = origin + pathname;
    const { protected_resource: resource, authorization_server: server } = this.recorded;
    const body = typeof init.body === 'string' ? init.body : '';
    const method = init.method ?? 'GET';
    this.calls.push({ method, path: pathname, body });
    if (at === wellKnown('oauth-protected-resource', resource.resource)) return json(resource);
    if (at === wellKnown('oauth-authorization-server', server.issuer)) return json(server);
    if (at === server.registration_endpoint) {
      this.registrations.push(JSON.parse(body) as Record<string, unknown>);
      return json(this.recorded.registration, 201);
    }
    if (at === server.token_endpoint || at === server.revocation_endpoint)
      return this.token(new URLSearchParams(body));
    if (at === (this.recorded.mcp_url ?? resource.resource)) {
      const answered = Promise.resolve(this.mcp(method, body, new Headers(init.headers)));
      return this.heard(answered, init.signal);
    }
    return json({ error: 'not_found' }, 404);
  };
  private heard<T>(work: Promise<T>, signal: RequestInit['signal']) {
    return signal ? abortable(work, signal) : work;
  }
  authorize(authorizeUrl: string) {
    const url = new URL(authorizeUrl);
    const code = `code-${this.challenges.size + 1}`;
    this.challenges.set(code, url.searchParams.get('code_challenge') ?? '');
    return { code, state: url.searchParams.get('state') ?? '' };
  }
  private issue() {
    const access = `access-${++this.issued}`;
    if (!this.rejectAll) this.valid.add(access);
    return {
      access_token: access,
      refresh_token: `refresh-${this.issued}`,
      token_type: this.recorded.token_type ?? 'bearer',
      expires_in: 3600,
    };
  }
  private token(form: URLSearchParams) {
    if (form.get('token_type_hint')) {
      this.revoked.push(form.get('token') ?? '');
      return json({});
    }
    if (form.get('client_secret') !== this.clientSecret)
      return json({ error: 'invalid_client' }, 401);
    if (form.get('grant_type') === 'refresh_token') {
      this.refreshes++;
      if (this.refuseRefresh) return json({ error: 'invalid_grant' }, 400);
      return json(this.issue());
    }
    const challenge = this.challenges.get(form.get('code') ?? '');
    const verifier = createHash('sha256')
      .update(form.get('code_verifier') ?? '')
      .digest('base64url');
    if (
      !challenge ||
      challenge !== verifier ||
      form.get('client_id') !== this.recorded.registration.client_id
    )
      return json({ error: 'invalid_grant' }, 400);
    return json(this.issue());
  }
  private mcp(method: string, body: string, headers: Headers) {
    const token = (headers.get('authorization') ?? '').replace('Bearer ', '');
    if (!this.valid.has(token) || this.rejectNext) {
      this.rejectNext = false;
      return new Response(null, { status: 401 });
    }
    if (method === 'DELETE') return new Response(null, { status: 200 });
    const message = JSON.parse(body) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: unknown };
    };
    if (message.id === undefined) return new Response(null, { status: 202 });
    if (message.method === 'initialize')
      return json({ jsonrpc: '2.0', id: message.id, result: this.recorded.initialize }, 200, {
        'mcp-session-id': 'session-1',
      });
    if (message.method === 'tools/list' && this.failToolList)
      return new Response(null, { status: 503 });
    if (message.method === 'tools/list')
      return json({ jsonrpc: '2.0', id: message.id, result: { tools: this.recorded.tools } });
    return this.answerTool?.() ?? this.toolResult(message);
  }
  private toolResult(message: { id?: number; params?: { name?: string; arguments?: unknown } }) {
    const name = message.params?.name ?? '';
    this.toolCalls.push({ name, arguments: message.params?.arguments });
    const answer = this.recorded.results[name] ?? {
      content: [{ type: 'text', text: `No recorded result for ${name}` }],
      isError: true,
    };
    const event = `event: message\rdata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: answer })}\r\r`;
    return new Response(`: keepalive\r\r${event}`, {
      status: 200,
      headers: { 'content-type': 'Text/Event-Stream; charset=utf-8' },
    });
  }
}

export class NotionServer extends RecordedServer {
  constructor() {
    super(notion);
  }
}
