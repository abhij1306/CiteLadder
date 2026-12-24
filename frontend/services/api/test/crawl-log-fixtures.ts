import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app.ts';
import { crawlLogs } from '../src/config/crawl-logs.ts';
import { createSource } from '../src/crawl-logs/sources.ts';
import { testConfig, testDatabase } from './support.ts';
import { VisibilityFixtures, type Tenant } from './visibility-fixtures.ts';

const now = new Date();
export const scope = (t: Tenant) => ({ workspaceId: t.workspaceId, projectId: t.projectId });
export const event = (changes: Record<string, unknown> = {}) => ({
  timestamp: now.toISOString(),
  host: 'acme.example',
  path: '/products/guide.pdf?secret=drop#fragment',
  method: 'GET',
  status: 200,
  user_agent: 'GPTBot/1.0 private-agent',
  client_ip: '192.0.2.2',
  ...changes,
});
export const body = (...rows: Record<string, unknown>[]) =>
  Buffer.from(rows.map((r) => JSON.stringify(r)).join('\n'));
export function crawlLogHarness() {
  const config = testConfig(),
    db = testDatabase(config),
    fixtures = new VisibilityFixtures(db),
    app = createApp(config, db);
  const original = { ...crawlLogs };
  async function setup(
    kind: 'custom' | 'upload' | 'cloudflare_worker' | 'cloudflare_logpush' = 'custom',
  ) {
    const tenant = await fixtures.tenant();
    const result = await createSource(db, scope(tenant), tenant.userId, {
      setup: kind,
      origin: 'https://acme.example',
      format: 'ndjson',
    });
    const source = await db
      .selectFrom('crawl_log_sources')
      .selectAll()
      .where('id', '=', result.id)
      .executeTakeFirstOrThrow();
    return { tenant, source, token: result.token! };
  }
  const send = (
    id: string,
    token: string,
    payload: Buffer | ReadableStream,
    {
      key = randomUUID(),
      headers,
      through = app,
      signal,
    }: {
      key?: string;
      headers?: Record<string, string>;
      through?: typeof app;
      signal?: AbortSignal;
    } = {},
  ) =>
    through.request('/v1/crawl-logs/ingest/' + id, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/x-ndjson',
        'idempotency-key': key,
        ...headers,
      },
      body: payload instanceof ReadableStream ? payload : new Uint8Array(payload),
      duplex: 'half',
      signal,
    });
  return { config, db, fixtures, app, original, now, setup, send };
}
