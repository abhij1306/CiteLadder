import { randomUUID } from 'node:crypto';

import {
  ALERT_RULE_KINDS,
  type AlertRuleKind,
  type AlertSettings,
  type AlertSettingsRequest,
} from '@citeladder/contracts/alerts';

import { policy } from '../config.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { ApiError } from '../errors.ts';
import { createSecretCipher } from '../integrations/fernet.ts';
import type { ProjectScope } from '../projects/brand-profile.ts';

const { alerts } = policy;

export type EffectiveRule = { enabled: boolean; threshold: number | null };

export async function effectiveRules(
  db: Database,
  scope: ProjectScope,
): Promise<Map<AlertRuleKind, EffectiveRule>> {
  const rows = await db
    .selectFrom('project_alert_rules')
    .select(['rule_kind', 'enabled', 'threshold'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .execute();
  const saved = new Map(rows.map((row) => [row.rule_kind, row]));
  return new Map(
    ALERT_RULE_KINDS.map((kind) => {
      const fallback = alerts.rules[kind];
      const row = saved.get(kind);
      return [
        kind,
        {
          enabled: row?.enabled ?? fallback.enabled,
          threshold: fallback.threshold === null ? null : (row?.threshold ?? fallback.threshold),
        },
      ];
    }),
  );
}

export async function readAlertSettings(
  db: Database,
  scope: ProjectScope,
  viewer: { userId: string; seesMembers: boolean },
): Promise<AlertSettings> {
  const [rules, members, recipients, webhook] = await Promise.all([
    effectiveRules(db, scope),
    db
      .selectFrom('workspace_members as m')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .select(['u.id', 'u.email'])
      .where('m.workspace_id', '=', scope.workspaceId)
      .where('u.is_active', '=', true)
      .$if(!viewer.seesMembers, (query) => query.where('u.id', '=', viewer.userId))
      .orderBy('u.email')
      .execute(),
    db
      .selectFrom('project_alert_recipients')
      .select(['channel', 'user_id'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .execute(),
    db
      .selectFrom('workspace_alert_webhooks')
      .select('workspace_id')
      .where('workspace_id', '=', scope.workspaceId)
      .executeTakeFirst(),
  ]);
  const selected = new Set(recipients.flatMap((row) => (row.user_id ? [row.user_id] : [])));
  return {
    rules: [...rules].map(([kind, rule]) => ({
      kind,
      ...rule,
      default_enabled: alerts.rules[kind].enabled,
      default_threshold: alerts.rules[kind].threshold,
    })),
    members: members.map((member) => ({
      user_id: member.id,
      email: member.email,
      selected: selected.has(member.id),
    })),
    slack: {
      webhook_set: webhook !== undefined,
      selected: recipients.some((row) => row.channel === 'slack'),
    },
  };
}

function ruleRows(input: {
  scope: ProjectScope;
  request: AlertSettingsRequest;
  userId: string;
  at: Date;
}) {
  const { scope, request, userId, at } = input;
  const kinds = new Set<AlertRuleKind>();
  return request.rules.map((rule) => {
    if (kinds.has(rule.kind)) throw new ApiError(422, `Alert rule ${rule.kind} is listed twice`);
    kinds.add(rule.kind);
    const takesThreshold = alerts.rules[rule.kind].threshold !== null;
    if (takesThreshold !== (rule.threshold !== null))
      throw new ApiError(
        422,
        takesThreshold
          ? `Alert rule ${rule.kind} needs a threshold`
          : `Alert rule ${rule.kind} takes no threshold`,
      );
    return {
      id: randomUUID(),
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      rule_kind: rule.kind,
      enabled: rule.enabled,
      threshold: rule.threshold,
      updated_by_user_id: userId,
      created_at: at,
      updated_at: at,
    };
  });
}

export async function saveAlertSettings(
  db: Database,
  input: { scope: ProjectScope; userId: string; request: AlertSettingsRequest },
): Promise<AlertSettings> {
  const { scope, userId, request } = input;
  const at = new Date();
  const rows = ruleRows({ scope, request, userId, at });
  const userIds = [...new Set(request.recipient_user_ids)];
  await inTransaction(db, async (trx) => {
    await trx
      .selectFrom('projects')
      .select('id')
      .where('workspace_id', '=', scope.workspaceId)
      .where('id', '=', scope.projectId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    const members = userIds.length
      ? await trx
          .selectFrom('workspace_members')
          .select('user_id')
          .where('workspace_id', '=', scope.workspaceId)
          .where('user_id', 'in', userIds)
          .execute()
      : [];
    if (members.length !== userIds.length)
      throw new ApiError(422, 'Alert recipients must be members of this workspace');
    if (rows.length)
      await trx
        .insertInto('project_alert_rules')
        .values(rows)
        .onConflict((conflict) =>
          conflict.constraint('uq_project_alert_rules_kind').doUpdateSet((eb) => ({
            enabled: eb.ref('excluded.enabled'),
            threshold: eb.ref('excluded.threshold'),
            updated_by_user_id: eb.ref('excluded.updated_by_user_id'),
            updated_at: eb.ref('excluded.updated_at'),
          })),
        )
        .execute();
    await trx
      .deleteFrom('project_alert_recipients')
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .execute();
    const recipients = [
      ...userIds.map((id) => ({ channel: 'email', user_id: id })),
      ...(request.slack ? [{ channel: 'slack', user_id: null }] : []),
    ];
    if (recipients.length)
      await trx
        .insertInto('project_alert_recipients')
        .values(
          recipients.map((recipient) => ({
            id: randomUUID(),
            workspace_id: scope.workspaceId,
            project_id: scope.projectId,
            ...recipient,
            created_at: at,
          })),
        )
        .execute();
  });
  return readAlertSettings(db, scope, { userId, seesMembers: true });
}

export function slackWebhookUrl(raw: string): URL {
  const invalid = () => new ApiError(422, 'Enter a Slack incoming-webhook URL');
  if (!URL.canParse(raw)) throw invalid();
  const url = new URL(raw);
  const { origin, path_prefix } = alerts.slack;
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.startsWith(path_prefix) ||
    url.pathname.length <= path_prefix.length
  )
    throw invalid();
  return url;
}

export async function setSlackWebhook(
  db: Database,
  input: { workspaceId: string; userId: string; url: string; encryptionKey: string },
) {
  const url = slackWebhookUrl(input.url);
  const at = new Date();
  const encrypted = createSecretCipher(input.encryptionKey).encrypt(url.href);
  await db
    .insertInto('workspace_alert_webhooks')
    .values({
      workspace_id: input.workspaceId,
      webhook_url_encrypted: encrypted,
      updated_by_user_id: input.userId,
      created_at: at,
      updated_at: at,
    })
    .onConflict((conflict) =>
      conflict.column('workspace_id').doUpdateSet({
        webhook_url_encrypted: encrypted,
        updated_by_user_id: input.userId,
        updated_at: at,
      }),
    )
    .execute();
  return { webhook_set: true };
}

export async function clearSlackWebhook(db: Database, workspaceId: string): Promise<void> {
  await db.deleteFrom('workspace_alert_webhooks').where('workspace_id', '=', workspaceId).execute();
}

export async function clearDepartedWebhook(
  trx: Database,
  departed: { workspaceId: string; userId: string },
): Promise<void> {
  await trx
    .deleteFrom('workspace_alert_webhooks')
    .where('workspace_id', '=', departed.workspaceId)
    .where('updated_by_user_id', '=', departed.userId)
    .execute();
}
