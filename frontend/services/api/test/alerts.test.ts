import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { alertDelivery } from '../src/alerts/delivery.ts';
import { alertEvaluation, evaluateAlerts } from '../src/alerts/evaluation.ts';
import { alertMessage } from '../src/alerts/message.ts';
import { saveAlertSettings } from '../src/alerts/settings.ts';
import { createApp } from '../src/app.ts';
import { transitionAudit } from '../src/audits/state.ts';
import { policy } from '../src/config.ts';
import { loadWorkerSettings } from '../src/config/analytics.ts';
import { createSource } from '../src/crawl-logs/sources.ts';
import { drainWorkspace } from './analytics-drain.ts';
import { TEST_SESSION_COOKIE, sessionToken, testConfig, testDatabase } from './support.ts';
import { VisibilityFixtures, type Tenant } from './visibility-fixtures.ts';

const config = testConfig({ RESEND_API_KEY: 'test-only-resend' });
const db = testDatabase(config);
const fixtures = new VisibilityFixtures(db);
const app = createApp(config, db);
const SLACK = 'https://hooks.slack.com/services/T000/B000/secret-token';
const retryNow = { ...loadWorkerSettings({}), retryDelaySeconds: 0, retryMaxDelaySeconds: 0 };

afterEach(() => fixtures.cleanup());
afterAll(() => db.destroy());

const scopeOf = (t: Tenant) => ({ workspaceId: t.workspaceId, projectId: t.projectId });
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

async function measuredAudit(
  t: Tenant,
  input: { visibility: number; share: number; minutes: number },
): Promise<string> {
  const id = await fixtures.audit(t, { configuration: { brand_name: 'Acme Corp' } });
  await db
    .updateTable('audits')
    .set({ created_at: minutesAgo(input.minutes) })
    .where('id', '=', id)
    .execute();
  await fixtures.metricSnapshot(t, id, {
    visibilityScore: input.visibility,
    metrics: { share_of_voice: { share: { 'Acme Corp': input.share, Rival: 1 - input.share } } },
    finalize: false,
  });
  return id;
}

const alertRows = (t: Tenant) =>
  db
    .selectFrom('alerts')
    .select(['rule_kind', 'detail'])
    .where('workspace_id', '=', t.workspaceId)
    .orderBy('rule_kind')
    .execute();

async function headers(t: Tenant) {
  const token = await sessionToken({ sub: t.userId, ver: 0 });
  return {
    cookie: `${TEST_SESSION_COOKIE}=${token}`,
    'x-workspace-id': t.workspaceId,
    'content-type': 'application/json',
  };
}

async function call(t: Tenant, path: string, init: { method?: string; body?: unknown } = {}) {
  const response = await app.request(path, {
    method: init.method ?? 'GET',
    headers: await headers(t),
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  return { status: response.status, text: await response.text() };
}

describe('alert rules over persisted projections', () => {
  it.each([
    {
      name: 'config defaults',
      rules: null,
      expected: [['visibility_drop', { previous: 70, current: 52, threshold: 10 }]],
    },
    {
      name: 'project thresholds',
      rules: [
        { kind: 'visibility_drop', enabled: true, threshold: 20 },
        { kind: 'share_of_voice_drop', enabled: true, threshold: 4 },
      ],
      expected: [['share_of_voice_drop', { previous: 50, current: 45, threshold: 4 }]],
    },
    {
      name: 'a disabled rule',
      rules: [{ kind: 'visibility_drop', enabled: false, threshold: 10 }],
      expected: [],
    },
  ] as const)('raises measured drops once under $name', async ({ rules, expected }) => {
    const t = await fixtures.tenant();
    if (rules)
      await saveAlertSettings(db, {
        scope: scopeOf(t),
        userId: t.userId,
        request: { rules: [...rules], recipient_user_ids: [], slack: false },
      });
    await measuredAudit(t, { visibility: 70, share: 0.5, minutes: 60 });
    const current = await measuredAudit(t, { visibility: 52, share: 0.45, minutes: 1 });
    const source = { source_kind: 'audit', source_id: current, phase: 'finalized' } as const;

    await evaluateAlerts(db, scopeOf(t), source);
    expect(await evaluateAlerts(db, scopeOf(t), source)).toEqual([]);

    const rows = await alertRows(t);
    expect(rows.map((row) => [row.rule_kind, row.detail])).toEqual(
      expected.map(([kind, detail]) => [kind, { kind, audit_id: current, ...detail }]),
    );
  });

  it('alerts a failed run once its terminal transition commits', async () => {
    const t = await fixtures.tenant();
    const failed = await fixtures.audit(t, { status: 'running' });
    const cancelled = await fixtures.audit(t, { status: 'running' });
    await transitionAudit(db, t.workspaceId, failed, 'failed', new Date(), 'provider down');
    await transitionAudit(db, t.workspaceId, cancelled, 'cancelled', new Date());

    await drainWorkspace(db, t.workspaceId, {
      executors: { [policy.alerts.evaluation_task_kind]: alertEvaluation },
    });

    expect(await alertRows(t)).toEqual([
      {
        rule_kind: 'run_failed',
        detail: { kind: 'run_failed', run: 'audit', run_id: failed, error: '', threshold: null },
      },
    ]);
  });
});

describe('repeated and quoted alert content', () => {
  it('raises a source that stalls repeatedly once a day', async () => {
    const t = await fixtures.tenant();
    const { id } = await createSource(db, scopeOf(t), t.userId, {
      setup: 'custom',
      origin: 'https://acme.example',
      format: 'ndjson',
    });
    const stallAt = async (stalledAt: string) => {
      await db
        .updateTable('crawl_log_sources')
        .set({ stall_reason: 'no_receipts', stalled_at: new Date(stalledAt) })
        .where('id', '=', id)
        .execute();
      await evaluateAlerts(db, scopeOf(t), {
        source_kind: 'crawl_logs',
      });
      return (await alertRows(t)).length;
    };
    const today = new Date().toISOString().slice(0, 10);
    expect(await stallAt(`${today}T00:00:00.001Z`)).toBe(1);
    expect(await stallAt(`${today}T00:00:00.002Z`)).toBe(1);
    expect(await stallAt(new Date(Date.now() + 86_400_000).toISOString())).toBe(2);
  });

  it.each([
    ['See https://evil.example/pay now', 'See evil[.]example/pay now'],
    ['Costs 4.5x more. Too slow', 'Costs 4.5x more. Too slow'],
  ])('quotes the objection %j without a working link', (name, shown) => {
    const { text } = alertMessage({
      detail: { kind: 'new_objection', origin: 'probe', names: [name], total: 1, threshold: null },
      project: { id: 'project', name: 'Acme' },
      frontendUrl: 'https://app.citeladder.test',
    });
    expect(text).toContain(shown);
    expect(text).not.toContain('https://evil.example');
  });

  it('writes the names of a project and a log source on one line without a working link', () => {
    const message = (project: string, source: string) =>
      alertMessage({
        detail: {
          kind: 'log_source_stalled',
          source_name: source,
          reason: 'no data',
          threshold: null,
        },
        project: { id: 'project', name: project },
        frontendUrl: 'https://app.citeladder.test',
      });
    const { subject, text } = message(
      'Acme\r\nVerify at https://evil.example/pay',
      'Edge\nhttps://evil.example/logs',
    );
    expect(subject).toContain(': Acme Verify at evil[.]example/pay');
    expect(text).toContain('Log source Edge evil[.]example/logs stopped sending logs');
    expect(`${subject}${text}`).not.toContain('evil.example');
    expect(message('acme.com', 'Edge').subject).toContain(': acme.com');
    expect(message('A'.repeat(300), 'Edge').subject.length).toBeLessThan(120);
    for (const padding of ['', 'A']) {
      const { subject: emoji } = message(padding + '👍🏽'.repeat(60), 'Edge');
      expect(emoji).toContain(`: ${padding}${'👍🏽'.repeat(19)}…`);
    }
  });
});

describe('alert delivery', () => {
  it('sends each recipient once through the PostgreSQL queue and retries only failures', async () => {
    const t = await fixtures.tenant();
    const colleague = await fixtures.user();
    await fixtures.member(t.workspaceId, colleague, 'member');
    expect(
      (await call(t, '/api/v1/alerts/slack-webhook', { method: 'PUT', body: { url: SLACK } }))
        .status,
    ).toBe(200);
    await saveAlertSettings(db, {
      scope: scopeOf(t),
      userId: t.userId,
      request: { rules: [], recipient_user_ids: [t.userId, colleague], slack: true },
    });
    for (const [index, user] of [t.userId, colleague].entries())
      await db
        .updateTable('users')
        .set({ email: `person${index}-${t.workspaceId}@acme-alerts.com` })
        .where('id', '=', user)
        .execute();
    await db
      .updateTable('projects')
      .set({ name: 'Acme <!channel>' })
      .where('id', '=', t.projectId)
      .execute();
    const audit = await fixtures.audit(t, { status: 'failed' });
    await evaluateAlerts(db, scopeOf(t), {
      source_kind: 'audit',
      source_id: audit,
      phase: 'finalized',
    });

    const sent: { url: string; key: string | null; body: string }[] = [];
    let slackFailures = 1;
    const delivering = testConfig({ RESEND_API_KEY: 'test-only-resend' });
    delivering.auth.fetch = (url, init) => {
      const target = String(url);
      sent.push({
        url: target,
        key: new Headers(init?.headers).get('idempotency-key'),
        body: String(init?.body),
      });
      const failing = target === SLACK && slackFailures-- > 0;
      return Promise.resolve(new Response('{}', { status: failing ? 500 : 200 }));
    };
    const deliver = alertDelivery({ config: () => delivering });
    await drainWorkspace(
      db,
      t.workspaceId,
      { executors: { [policy.alerts.delivery_task_kind]: deliver } },
      retryNow,
    );

    const deliveries = await db
      .selectFrom('alert_deliveries')
      .select(['id', 'channel', 'user_id', 'status', 'attempt_count'])
      .where('workspace_id', '=', t.workspaceId)
      .orderBy('channel')
      .orderBy('user_id')
      .execute();
    expect(deliveries.map((row) => [row.channel, row.status, row.attempt_count]).sort()).toEqual([
      ['email', 'skipped', 1],
      ['email', 'skipped', 1],
      ['slack', 'sent', 2],
    ]);
    expect(sent.filter((call) => call.url === SLACK)).toHaveLength(2);
    expect(sent.every((call) => call.url === SLACK)).toBe(true);
    const slackBody = sent.find((call) => call.url === SLACK)?.body ?? '';
    expect(slackBody).toContain('Run failed: Acme');
    expect(slackBody).toContain('Acme &lt;!channel&gt;');
    expect(slackBody).toContain(`/runs?project=${t.projectId}`);

    const task = await db
      .selectFrom('analytics_tasks')
      .selectAll()
      .where('workspace_id', '=', t.workspaceId)
      .where('task_kind', '=', policy.alerts.delivery_task_kind)
      .executeTakeFirstOrThrow();
    expect(task.status).toBe('succeeded');
    await deliver(task, { db, checkCancelled: () => Promise.resolve(), maxAttempts: 5 });
    expect(sent).toHaveLength(2);
  });
});

describe('alert settings routes', () => {
  it('keeps settings inside the workspace and never returns the webhook URL', async () => {
    const a = await fixtures.tenant();
    const b = await fixtures.tenant();
    const settingsPath = (t: Tenant) => `/api/v1/projects/${t.projectId}/alerts/settings`;

    const foreign = await call(a, settingsPath(a), {
      method: 'PUT',
      body: { rules: [], recipient_user_ids: [b.userId], slack: false },
    });
    expect(foreign.status).toBe(422);
    expect((await call(a, settingsPath(b))).status).toBe(404);

    const rejected = await call(a, '/api/v1/alerts/slack-webhook', {
      method: 'PUT',
      body: { url: 'https://hooks.slack.com.evil.example/services/T000/B000/x' },
    });
    expect(rejected.status).toBe(422);
    const saved = await call(a, '/api/v1/alerts/slack-webhook', {
      method: 'PUT',
      body: { url: SLACK },
    });
    expect(JSON.parse(saved.text)).toEqual({ webhook_set: true });

    const read = await call(a, settingsPath(a));
    expect(read.status).toBe(200);
    expect(read.text).not.toContain('secret-token');
    expect(JSON.parse(read.text)).toMatchObject({
      slack: { webhook_set: true, selected: false },
      members: [{ user_id: a.userId, selected: false }],
    });
    const stored = await db
      .selectFrom('workspace_alert_webhooks')
      .select('webhook_url_encrypted')
      .where('workspace_id', '=', a.workspaceId)
      .executeTakeFirstOrThrow();
    expect(stored.webhook_url_encrypted).not.toContain('secret-token');
    expect((await call(b, settingsPath(b))).text).toContain('"webhook_set":false');

    const member = await fixtures.user();
    await fixtures.member(a.workspaceId, member, 'member');
    const asMember = { ...a, userId: member };
    expect(
      (await call(asMember, '/api/v1/alerts/slack-webhook', { method: 'DELETE' })).status,
    ).toBe(403);
    expect((await call(a, '/api/v1/alerts/slack-webhook', { method: 'DELETE' })).status).toBe(204);

    const viewer = await fixtures.user();
    await fixtures.member(a.workspaceId, viewer, 'viewer');
    const listed = async (userId: string) => {
      const { text } = await call({ ...a, userId }, settingsPath(a));
      const { members } = JSON.parse(text) as { members: { user_id: string }[] };
      return members.map((entry) => entry.user_id).sort();
    };
    expect(await listed(viewer)).toEqual([viewer]);
    expect(await listed(member)).toEqual([a.userId, member, viewer].sort());
  });
});
