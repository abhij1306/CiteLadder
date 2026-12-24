import type { Selectable } from 'kysely';
import { z } from 'zod';

import { scoringConfig } from '../analysis/scoring.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import type { Audits } from '../generated/db-schema.ts';
import type { ProjectScope } from '../projects/brand-profile.ts';
import type { Finding } from './detail.ts';
import { perceptionFindings } from './perception-findings.ts';
import {
  alertedSubjects,
  listedNames,
  points,
  ruleOn,
  subjectKey,
  type Rules,
} from './subjects.ts';
import { frozenSettings } from '../audits/audit-row.ts';
import { runConfigurations } from '../visibility/run-configurations.ts';

type Audit = Pick<
  Selectable<Audits>,
  'id' | 'status' | 'audit_scope' | 'launch_id' | 'configuration' | 'created_at' | 'error_message'
>;
export type AuditPhase = 'finalized' | 'perception';

const ANSWERED = [
  policy.audits.constants.audit_status_completed,
  policy.audits.constants.audit_status_partially_completed,
];
const shareSchema = z.object({
  share_of_voice: z.object({ share: z.record(z.string(), z.number().nullable()) }),
});

function snapshots(db: Database, scope: ProjectScope) {
  return db
    .selectFrom('metric_snapshots as m')
    .innerJoin('audits as a', (join) =>
      join.onRef('a.id', '=', 'm.audit_id').onRef('a.workspace_id', '=', 'm.workspace_id'),
    )
    .select(['m.audit_id', 'm.visibility_score', 'm.metrics'])
    .where('m.workspace_id', '=', scope.workspaceId)
    .where('m.project_id', '=', scope.projectId)
    .orderBy('a.created_at', 'desc')
    .orderBy('m.created_at', 'desc')
    .limit(1);
}

function brandShare(
  snapshot: { audit_id: string; metrics: unknown },
  settings: ReadonlyMap<string, unknown>,
): number | null {
  const parsed = shareSchema.safeParse(snapshot.metrics);
  if (!parsed.success) return null;
  const share =
    parsed.data.share_of_voice.share[scoringConfig(settings.get(snapshot.audit_id)).brandName];
  return typeof share === 'number' ? share * 100 : null;
}

async function trendFindings(
  db: Database,
  scope: ProjectScope,
  input: { audit: Audit; rules: Rules },
): Promise<Finding[]> {
  const { audit, rules } = input;
  const [current, previous] = await Promise.all([
    snapshots(db, scope).where('m.audit_id', '=', audit.id).executeTakeFirst(),
    snapshots(db, scope)
      .where('a.audit_scope', '=', audit.audit_scope)
      .where('a.status', 'in', ANSWERED)
      .where('a.created_at', '<', audit.created_at)
      .executeTakeFirst(),
  ]);
  if (!current || !previous) return [];
  const settings = await runConfigurations(db, {
    ...scope,
    auditIds: [current.audit_id, previous.audit_id],
  });
  const findings: Finding[] = [];
  const drop = (
    kind: 'visibility_drop' | 'share_of_voice_drop',
    before: number | null,
    now: number | null,
  ) => {
    const rule = ruleOn(rules, kind);
    if (!rule || before === null || now === null) return;
    if (before - now < (rule.threshold ?? 0) || before <= now) return;
    findings.push({
      sourceKind: 'audit',
      sourceId: audit.id,
      dedupeKey: `${kind}:${audit.id}`,
      subjectIds: [],
      detail: {
        kind,
        audit_id: audit.id,
        previous: points(before),
        current: points(now),
        threshold: rule.threshold,
      },
    });
  };
  drop('visibility_drop', previous.visibility_score, current.visibility_score);
  drop('share_of_voice_drop', brandShare(previous, settings), brandShare(current, settings));
  return findings;
}

async function newCompetitorFindings(
  db: Database,
  scope: ProjectScope,
  input: { auditId: string; rules: Rules },
): Promise<Finding[]> {
  const rule = ruleOn(input.rules, 'new_competitor');
  if (!rule) return [];
  const [candidates, alerted] = await Promise.all([
    db
      .selectFrom('observed_entity_candidates as c')
      .select(['c.id', 'c.name'])
      .where('c.workspace_id', '=', scope.workspaceId)
      .where('c.project_id', '=', scope.projectId)
      .where('c.audit_id', '=', input.auditId)
      .where('c.status', '=', policy.audits.observed_competitors.status_pending)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('observed_entity_candidates as seen')
              .select('seen.id')
              .whereRef('seen.workspace_id', '=', 'c.workspace_id')
              .whereRef('seen.project_id', '=', 'c.project_id')
              .whereRef('seen.audit_id', '<>', 'c.audit_id')
              .whereRef('seen.kind', '=', 'c.kind')
              .whereRef('seen.created_at', '<', 'c.created_at')
              .where((eb) =>
                eb.or([
                  eb('seen.domain', '=', eb.ref('c.domain')),
                  eb('seen.name_key', '=', eb.ref('c.name_key')),
                ]),
              ),
          ),
        ),
      )
      .execute(),
    alertedSubjects(db, scope, { rule: 'new_competitor', sourceId: input.auditId }),
  ]);
  const fresh = candidates.filter((candidate) => !alerted.has(candidate.id));
  if (!fresh.length) return [];
  const subjects = fresh.map((candidate) => candidate.id);
  return [
    {
      sourceKind: 'audit',
      sourceId: input.auditId,
      dedupeKey: subjectKey('new_competitor', input.auditId, subjects),
      subjectIds: subjects,
      detail: {
        kind: 'new_competitor',
        audit_id: input.auditId,
        names: listedNames(fresh.map((candidate) => candidate.name)),
        total: fresh.length,
        threshold: rule.threshold,
      },
    },
  ];
}

function failedRun(audit: Audit, rules: Rules): Finding[] {
  const rule = ruleOn(rules, 'run_failed');
  if (!rule || audit.status !== 'failed') return [];
  const group = audit.id;
  return [
    {
      sourceKind: 'audit',
      sourceId: group,
      dedupeKey: `run_failed:${group}`,
      subjectIds: [],
      detail: {
        kind: 'run_failed',
        run: 'audit',
        run_id: audit.id,
        error: audit.error_message.slice(0, policy.alerts.error_max_chars),
        threshold: rule.threshold,
      },
    },
  ];
}

export async function auditFindings(
  db: Database,
  scope: ProjectScope,
  input: { auditId: string; phase: AuditPhase; rules: Rules },
): Promise<Finding[]> {
  const audit = await db
    .selectFrom('audits')
    .select([
      'id',
      'status',
      'audit_scope',
      'launch_id',
      frozenSettings(),
      'created_at',
      'error_message',
    ])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', input.auditId)
    .executeTakeFirst();
  if (!audit) return [];
  const { rules } = input;
  if (input.phase === 'finalized' && !ANSWERED.includes(audit.status))
    return failedRun(audit, rules);
  if (!ANSWERED.includes(audit.status)) return [];
  const competitors = await newCompetitorFindings(db, scope, { auditId: audit.id, rules });
  if (input.phase === 'finalized')
    return [...(await trendFindings(db, scope, { audit, rules })), ...competitors];
  return [...(await perceptionFindings(db, scope, { audit, rules })), ...competitors];
}
