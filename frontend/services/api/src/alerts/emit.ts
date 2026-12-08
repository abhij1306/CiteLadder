import { randomUUID } from 'node:crypto';

import { inTransaction, type Database } from '../db/database.ts';
import type { ProjectScope } from '../projects/brand-profile.ts';
import { queueDelivery } from './delivery.ts';
import type { Finding } from './detail.ts';

async function targets(trx: Database, scope: ProjectScope) {
  const [recipients, webhook] = await Promise.all([
    trx
      .selectFrom('project_alert_recipients')
      .select(['channel', 'user_id'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .orderBy('channel')
      .orderBy('user_id')
      .execute(),
    trx
      .selectFrom('workspace_alert_webhooks')
      .select('workspace_id')
      .where('workspace_id', '=', scope.workspaceId)
      .executeTakeFirst(),
  ]);
  return recipients.filter((recipient) => recipient.channel === 'email' || webhook !== undefined);
}

export function emitFindings(
  db: Database,
  scope: ProjectScope,
  findings: readonly Finding[],
): Promise<string[]> {
  if (!findings.length) return Promise.resolve([]);
  return inTransaction(db, async (trx) => {
    const recipients = await targets(trx, scope);
    const emitted: string[] = [];
    for (const finding of findings) {
      const at = new Date();
      const inserted = await trx // NOSONAR
        .insertInto('alerts')
        .values({
          id: randomUUID(),
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          rule_kind: finding.detail.kind,
          source_kind: finding.sourceKind,
          source_id: finding.sourceId,
          dedupe_key: finding.dedupeKey,
          subject_ids: JSON.stringify(finding.subjectIds),
          detail: JSON.stringify(finding.detail),
          created_at: at,
        })
        .onConflict((conflict) => conflict.constraint('uq_alerts_dedupe').doNothing())
        .returning('id')
        .executeTakeFirst();
      if (!inserted) continue;
      emitted.push(inserted.id);
      if (!recipients.length) continue;
      await queueDelivery(trx, { scope, alertId: inserted.id, recipients, at }); // NOSONAR
    }
    return emitted;
  });
}
