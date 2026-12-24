import { randomUUID } from 'node:crypto';

import { readFrozenSearchRequest } from '../audits/frozen-configuration.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { record, strings } from '../db/json.ts';
import { parseUuid } from '../http/uuid.ts';
import { enqueueOpportunityRefresh } from '../opportunities/enqueue.ts';
import type { ProjectScope as Scope } from '../projects/brand-profile.ts';
import { enqueueTask } from '../queue/enqueue.ts';
import { payloadString, taskProject, type Executor } from '../queue/executor.ts';
import { rankEvidence } from './prompts.ts';
import { hostDomain, readRankSerp, type RankRoster } from './serp.ts';

const rt = policy.rank_tracking;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

export function enqueueRankChecks(
  db: Database,
  audit: { workspaceId: string; projectId: string; scope: string; auditId: string },
) {
  if (audit.scope !== rt.audit_scope) return Promise.resolve(null);
  return enqueueTask(db, {
    workspaceId: audit.workspaceId,
    projectId: audit.projectId,
    kind: rt.task_kind,
    payload: { audit_id: audit.auditId },
    keyParts: [audit.auditId, rt.parser_version],
    maxAttempts: rt.task_max_attempts,
  });
}

async function rankRoster(db: Database, scope: Scope): Promise<RankRoster> {
  const [project, owned, competitors] = await Promise.all([
    db
      .selectFrom('projects')
      .select('website_url')
      .where('workspace_id', '=', scope.workspaceId)
      .where('id', '=', scope.projectId)
      .executeTakeFirst(),
    db
      .selectFrom('owned_domains')
      .select('domain')
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .execute(),
    db
      .selectFrom('competitors')
      .select(['id', 'name', 'domains'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .orderBy('name')
      .orderBy('id')
      .execute(),
  ]);
  const domains = (values: readonly string[]) => new Set(values.map(hostDomain).filter(Boolean));
  return {
    owned: domains([project?.website_url ?? '', ...owned.map((row) => row.domain)]),
    competitors: competitors.map((row) => ({
      id: row.id,
      name: row.name,
      domains: domains(strings(row.domains)),
    })),
  };
}

function pendingTasks(db: Database, scope: Scope & { auditId: string }, after: string | null) {
  return db
    .selectFrom('audit_tasks as t')
    .innerJoin('audit_prompt_snapshots as s', (join) =>
      join.onRef('s.audit_id', '=', 't.audit_id').onRef('s.prompt_index', '=', 't.prompt_index'),
    )
    .leftJoin('raw_response_artifacts as a', (join) =>
      join
        .onRef('a.id', '=', 't.result_artifact_id')
        .onRef('a.workspace_id', '=', 't.workspace_id'),
    )
    .select([
      't.id',
      't.status',
      't.error_code',
      't.request_snapshot',
      't.completed_at',
      't.updated_at',
      's.generation_evidence',
      'a.id as artifact_id',
      'a.provider_metadata',
    ])
    .where('t.workspace_id', '=', scope.workspaceId)
    .where('t.project_id', '=', scope.projectId)
    .where('t.audit_id', '=', scope.auditId)
    .where('t.status', 'in', ['succeeded', 'failed'])
    .where('t.id', '>', after ?? NIL_UUID)
    .orderBy('t.id')
    .limit(rt.derive_batch_size)
    .execute();
}

type TaskRow = Awaited<ReturnType<typeof pendingTasks>>[number];

function checkRow(
  scope: Scope & { auditId: string },
  task: TaskRow,
  input: { keywordId: string; roster: RankRoster; at: Date },
) {
  const frozen = readFrozenSearchRequest(task.request_snapshot);
  const base = {
    id: randomUUID(),
    workspace_id: scope.workspaceId,
    project_id: scope.projectId,
    keyword_id: input.keywordId,
    audit_id: scope.auditId,
    task_id: task.id,
    location_code: frozen.location_code ?? 0,
    language_code: frozen.language_code ?? '',
    device: frozen.device ?? 'desktop',
    serp_depth: Number(record(frozen.request_settings).depth ?? rt.serp_depth),
    parser_version: rt.parser_version,
    checked_at: task.completed_at ?? task.updated_at,
    created_at: input.at,
    competitor_positions: '[]',
  };
  const failed = (code: string) => ({
    ...base,
    artifact_id: task.artifact_id,
    outcome: 'failed',
    error_code: code.slice(0, 64) || 'check_failed',
    position: null,
    url: null,
    aio_present: null,
    aio_cited: null,
    aio_cited_url: null,
  });
  if (task.status !== 'succeeded' || task.artifact_id === null) return failed(task.error_code);
  const reading = readRankSerp(record(task.provider_metadata).raw_response, input.roster);
  if (reading.kind === 'unreadable') return failed('parser_error');
  return {
    ...base,
    artifact_id: task.artifact_id,
    parser_version:
      reading.aio.kind === 'unresolved' ? rt.unresolved_sources_version : rt.parser_version,
    outcome: 'observed',
    error_code: '',
    position: reading.position,
    url: reading.url,
    competitor_positions: JSON.stringify(reading.competitors),
    aio_present: reading.aio.kind !== 'absent',
    aio_cited: reading.aio.kind === 'absent' ? null : reading.aio.kind === 'cited',
    aio_cited_url: reading.aio.kind === 'cited' ? reading.aio.url : null,
  };
}

async function deriveRankChecks(db: Database, scope: Scope & { auditId: string }, at = new Date()) {
  const roster = await rankRoster(db, scope);
  let after: string | null = null;
  let written = 0;
  let derived = 0;
  for (;;) {
    const tasks = await pendingTasks(db, scope, after); // NOSONAR
    const last = tasks.at(-1);
    if (!last) break;
    after = last.id;
    const keyed = tasks.flatMap((task) => {
      const rank = rankEvidence(task.generation_evidence);
      return rank ? [{ task, keywordId: rank.keyword_id }] : [];
    });
    const live = keyed.length
      ? new Set(
          (
            await db // NOSONAR
              .selectFrom('rank_keywords')
              .select('id')
              .where('workspace_id', '=', scope.workspaceId)
              .where('project_id', '=', scope.projectId)
              .where(
                'id',
                'in',
                keyed.map((row) => row.keywordId),
              )
              .execute()
          ).map((row) => row.id),
        )
      : new Set<string>();
    const rows = keyed
      .filter((row) => live.has(row.keywordId))
      .map(({ task, keywordId }) => checkRow(scope, task, { keywordId, roster, at }));
    derived += rows.length;
    if (rows.length)
      written += (
        await db // NOSONAR
          .insertInto('rank_checks')
          .values(rows)
          .onConflict((conflict) => conflict.column('task_id').doNothing())
          .returning('id')
          .execute()
      ).length;
  }
  if (derived)
    await enqueueOpportunityRefresh(db, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      triggerKind: 'rank_checks',
      triggerId: scope.auditId,
    });
  return written;
}

export const rankChecksRun: Executor = async (task, { db }) => {
  const auditId = parseUuid(payloadString(task, 'audit_id'));
  if (auditId === null) throw new Error('rank_tracking_checks payload missing audit_id');
  const projectId = await taskProject(db, task);
  await deriveRankChecks(db, { workspaceId: task.workspace_id, projectId, auditId });
};
