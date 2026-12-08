import { randomUUID } from 'node:crypto';

import { sql } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { isoDateText } from '../db/timestamps.ts';
import {
  payloadArtifactId,
  requireProject,
  TerminalExecutorError,
  type Executor,
} from '../queue/executor.ts';
import { enqueueClassifyReferrals } from './enqueue.ts';
import { referralEventFields } from './events.ts';
import { compareText } from '../text-order.ts';
import { selectedPartition } from '../integrations/partitions.ts';

const { referrals } = policy;
const REFERRAL_DATASETS = Object.values(referrals.datasets).sort(compareText);
const INSERT_CHUNK = 1000;

export async function ownedArtifact(
  db: Database,
  workspaceId: string,
  artifactId: string,
  projectId: string,
) {
  const artifact = await db
    .selectFrom('integration_import_artifacts as artifact')
    .innerJoin('integration_sync_runs as run', (join) =>
      join
        .onRef('run.id', '=', 'artifact.sync_run_id')
        .onRef('run.workspace_id', '=', 'artifact.workspace_id'),
    )
    .select(['artifact.id', 'artifact.provider', 'artifact.sync_run_id'])
    .where('artifact.workspace_id', '=', workspaceId)
    .where('artifact.id', '=', artifactId)
    .where('run.project_id', '=', projectId)
    .executeTakeFirst();
  if (artifact === undefined) {
    throw new TerminalExecutorError(
      'import_artifact_missing',
      `unknown import artifact: ${artifactId}`,
    );
  }
  return artifact;
}

type RowCursor = Readonly<{ date: string; id: string }>;

function referralRowPage(
  db: Database,
  input: Readonly<{ artifactId: string; workspaceId: string; projectId: string }>,
  after: RowCursor | null,
) {
  const { artifactId, workspaceId, projectId } = input;
  return db
    .selectFrom('integration_metric_rows as row')
    .select([
      'row.id',
      'row.dataset',
      'row.dimension_key',
      isoDateText(sql.ref('row.date')).as('date'),
    ])
    .where('row.source_artifact_id', '=', artifactId)
    .where('row.workspace_id', '=', workspaceId)
    .where('row.project_id', '=', projectId)
    .where('row.dataset', 'in', REFERRAL_DATASETS)
    .where(selectedPartition({ workspaceId, projectId }, 'row'))
    .where(
      after
        ? sql<boolean>`(row.date, row.id) > (${after.date}::date, ${after.id}::uuid)`
        : sql<boolean>`true`,
    )
    .orderBy('row.date', 'asc')
    .orderBy('row.id', 'asc')
    .limit(INSERT_CHUNK)
    .execute();
}

async function* latestReferralRows(
  db: Database,
  input: Readonly<{ artifactId: string; workspaceId: string; projectId: string }>,
) {
  let after: RowCursor | null = null;
  for (;;) {
    const rows = await referralRowPage(db, input, after); // NOSONAR
    if (rows.length > 0) yield rows;
    const last = rows.at(-1);
    if (!last || rows.length < INSERT_CHUNK) return;
    after = last;
  }
}

export const ingestReferrals: Executor = async (task, { db, maxAttempts }) => {
  const projectId = requireProject(task);
  const artifactId = payloadArtifactId(task);
  await db.transaction().execute(async (trx) => {
    const artifact = await ownedArtifact(trx, task.workspace_id, artifactId, projectId);
    const now = new Date();
    const scope = { artifactId: artifact.id, workspaceId: task.workspace_id, projectId };
    for await (const rows of latestReferralRows(trx, scope)) {
      const events = rows.flatMap((row) => {
        const fields = referralEventFields(row);
        if (fields === null) return [];
        return [
          {
            ...fields,
            id: randomUUID(),
            workspace_id: task.workspace_id,
            project_id: projectId,
            source: artifact.provider,
            import_id: artifact.id,
            source_metric_row_id: row.id,
            occurred_at: `${row.date}T00:00:00Z`,
            raw: JSON.stringify(fields.raw),
            sanitize_version: referrals.sanitize_version,
            ingested_at: now,
          },
        ];
      });
      if (events.length > 0)
        await trx // NOSONAR
          .insertInto('referral_events')
          .values(events)
          .onConflict((conflict) => conflict.columns(['import_id', 'content_hash']).doNothing())
          .execute();
    }
    await enqueueClassifyReferrals(trx, {
      workspaceId: task.workspace_id,
      projectId,
      artifactId: artifact.id,
      maxAttempts,
    });
  });
};
