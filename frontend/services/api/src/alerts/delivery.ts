import { randomUUID } from 'node:crypto';

import { policy, loadConfig, type ServiceConfig } from '../config.ts';
import type { Database } from '../db/database.ts';
import { createSecretCipher } from '../integrations/fernet.ts';
import { failureFacts, getLogger } from '../logging.ts';
import type { ProjectScope } from '../projects/brand-profile.ts';
import { enqueueTask } from '../queue/enqueue.ts';
import { payloadString, type Executor } from '../queue/executor.ts';
import { alertDetailSchema } from './detail.ts';
import { alertMessage } from './message.ts';
import { slackWebhookUrl } from './settings.ts';
import { discardBody } from '../providers/response.ts';

const { alerts } = policy;

export type DeliveryDependencies = { config: () => ServiceConfig };

let live: ServiceConfig | undefined;
const LIVE: DeliveryDependencies = { config: () => (live ??= loadConfig()) };

type Outcome = { status: 'sent' } | { status: 'failed' | 'skipped'; code: string };
type Delivery = { id: string; workspace_id: string; channel: string; user_id: string | null };
type Message = ReturnType<typeof alertMessage>;

const SLACK_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
const slackText = (text: string) => text.replaceAll(/[&<>]/gu, (c) => SLACK_ESCAPES[c] ?? c);

export async function queueDelivery(
  trx: Database,
  input: {
    scope: ProjectScope;
    alertId: string;
    recipients: readonly { channel: string; user_id: string | null }[];
    at: Date;
  },
) {
  const { scope, alertId, at } = input;
  await trx
    .insertInto('alert_deliveries')
    .values(
      input.recipients.map((recipient) => ({
        id: randomUUID(),
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        alert_id: alertId,
        channel: recipient.channel,
        user_id: recipient.user_id,
        status: 'pending',
        attempt_count: 0,
        error_code: '',
        created_at: at,
        updated_at: at,
      })),
    )
    .execute();
  await enqueueTask(trx, {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    kind: alerts.delivery_task_kind,
    payload: { alert_id: alertId },
    keyParts: [alertId],
    maxAttempts: alerts.task_max_attempts,
  });
}

async function settle(db: Database, delivery: Delivery, outcome: Outcome) {
  const at = new Date();
  await db
    .updateTable('alert_deliveries')
    .set((eb) => ({
      status: outcome.status,
      attempt_count: eb('attempt_count', '+', 1),
      error_code: outcome.status === 'sent' ? '' : outcome.code,
      sent_at: outcome.status === 'sent' ? at : null,
      updated_at: at,
    }))
    .where('workspace_id', '=', delivery.workspace_id)
    .where('id', '=', delivery.id)
    .where('status', '!=', 'sent')
    .execute();
}

// This build sends no email; email recipients are skipped.
async function sendEmail(): Promise<Outcome> {
  return { status: 'skipped', code: 'mail_not_configured' };
}

export async function postToSlack(
  config: ServiceConfig,
  { url, message }: { url: URL; message: Message },
): Promise<Outcome> {
  try {
    const response = await (config.auth.fetch ?? fetch)(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(alerts.slack.timeout_ms),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: slackText(`*${message.subject}*\n${message.text}`),
        unfurl_links: false,
        unfurl_media: false,
      }),
    });
    discardBody(response);
    return response.ok
      ? { status: 'sent' }
      : { status: 'failed', code: `slack_${response.status}` };
  } catch (error) {
    getLogger('app.alerts').warning('alerts.slack_failed', failureFacts(error));
    return { status: 'failed', code: 'slack_unreachable' };
  }
}

async function sendSlack(
  db: Database,
  config: ServiceConfig,
  input: { delivery: Delivery; message: Message },
): Promise<Outcome> {
  const webhook = await db
    .selectFrom('workspace_alert_webhooks')
    .select('webhook_url_encrypted')
    .where('workspace_id', '=', input.delivery.workspace_id)
    .executeTakeFirst();
  if (!webhook) return { status: 'skipped', code: 'webhook_missing' };
  const key = String(config.settings.of(policy.settings.encryption_key));
  let url: URL;
  try {
    url = slackWebhookUrl(createSecretCipher(key).decrypt(webhook.webhook_url_encrypted));
  } catch {
    return { status: 'skipped', code: 'webhook_unreadable' };
  }
  return postToSlack(config, { url, message: input.message });
}

export function alertDelivery(deps: DeliveryDependencies = LIVE): Executor {
  return async (task, { db }) => {
    const alertId = payloadString(task, 'alert_id');
    if (!alertId) throw new Error('alert_delivery payload missing alert_id');
    const alert = await db
      .selectFrom('alerts as a')
      .innerJoin('projects as p', (join) =>
        join.onRef('p.id', '=', 'a.project_id').onRef('p.workspace_id', '=', 'a.workspace_id'),
      )
      .select(['a.detail', 'p.id', 'p.name'])
      .where('a.workspace_id', '=', task.workspace_id)
      .where('a.id', '=', alertId)
      .executeTakeFirst();
    if (!alert) return;
    const deliveries = await db
      .selectFrom('alert_deliveries')
      .select(['id', 'workspace_id', 'channel', 'user_id'])
      .where('workspace_id', '=', task.workspace_id)
      .where('alert_id', '=', alertId)
      .where('status', 'in', ['pending', 'failed'])
      .orderBy('id')
      .execute();
    if (!deliveries.length) return;
    const config = deps.config();
    const message = alertMessage({
      detail: alertDetailSchema.parse(alert.detail),
      project: { id: alert.id, name: alert.name },
      frontendUrl: config.auth.frontendUrl,
    });
    let failed = 0;
    for (const delivery of deliveries) {
      const outcome =
        delivery.channel === 'slack'
          ? await sendSlack(db, config, { delivery, message }) // NOSONAR
          : await sendEmail(); // NOSONAR
      await settle(db, delivery, outcome); // NOSONAR
      if (outcome.status === 'failed') failed += 1;
    }
    if (failed) throw new Error(`${failed} alert deliveries failed`);
  };
}
