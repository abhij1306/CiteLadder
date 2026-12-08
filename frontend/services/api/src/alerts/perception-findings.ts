import type { Selectable } from 'kysely';
import { sql } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import type { Audits } from '../generated/db-schema.ts';
import { newestOverrides } from '../perception/verdict-overrides.ts';
import type { ProjectScope } from '../projects/brand-profile.ts';
import type { Finding } from './detail.ts';
import {
  alertedSubjects,
  listedNames,
  points,
  ruleOn,
  subjectKey,
  type Rules,
} from './subjects.ts';

type Audit = Pick<Selectable<Audits>, 'id' | 'audit_scope' | 'created_at'>;

async function sentimentFindings(
  db: Database,
  scope: ProjectScope,
  input: { audit: Audit; rules: Rules },
): Promise<Finding[]> {
  const rule = ruleOn(input.rules, 'sentiment_shift');
  if (!rule) return [];
  const { audit } = input;
  const assessed = sql<number>`count(*) filter (where s.label <> 'not_assessable')`;
  const rows = await db
    .selectFrom('entity_sentiments as s')
    .innerJoin('answer_perceptions as p', (join) =>
      join.onRef('p.id', '=', 's.perception_id').onRef('p.workspace_id', '=', 's.workspace_id'),
    )
    .innerJoin('audits as a', (join) =>
      join.onRef('a.id', '=', 'p.audit_id').onRef('a.workspace_id', '=', 'p.workspace_id'),
    )
    .select([
      'p.audit_id',
      sql<number>`count(*) filter (where s.label = 'negative')::int`.as('negative'),
      sql<number>`${assessed}::int`.as('assessed'),
    ])
    .where('s.workspace_id', '=', scope.workspaceId)
    .where('p.project_id', '=', scope.projectId)
    .where('s.entity_kind', '=', 'brand')
    .where('s.low_confidence', '=', false)
    .where('s.model_omitted', '=', false)
    .where('a.audit_scope', '=', audit.audit_scope)
    .where('a.created_at', '<=', audit.created_at)
    .groupBy(['p.audit_id', 'a.created_at'])
    .having(assessed, '>=', policy.alerts.sentiment_min_assessed)
    .orderBy('a.created_at', 'desc')
    .orderBy('p.audit_id', 'desc')
    .limit(2)
    .execute();
  const [current, previous] = rows;
  if (current?.audit_id !== audit.id || !previous) return [];
  const before = (previous.negative / previous.assessed) * 100;
  const now = (current.negative / current.assessed) * 100;
  if (now - before < (rule.threshold ?? 0) || now <= before) return [];
  return [
    {
      sourceKind: 'audit',
      sourceId: audit.id,
      dedupeKey: `sentiment_shift:${audit.id}`,
      subjectIds: [],
      detail: {
        kind: 'sentiment_shift',
        audit_id: audit.id,
        previous: points(before),
        current: points(now),
        threshold: rule.threshold,
      },
    },
  ];
}

async function contradictionFindings(
  db: Database,
  scope: ProjectScope,
  input: { audit: Audit; rules: Rules },
): Promise<Finding[]> {
  const rule = ruleOn(input.rules, 'contradicted_fact');
  if (!rule) return [];
  const auditId = input.audit.id;
  const [verdicts, alerted] = await Promise.all([
    db
      .selectFrom('claim_verdicts as v')
      .innerJoin('fact_verifications as f', (join) =>
        join.onRef('f.id', '=', 'v.verification_id').onRef('f.workspace_id', '=', 'v.workspace_id'),
      )
      .innerJoin('answer_claims as c', (join) =>
        join.onRef('c.id', '=', 'v.claim_id').onRef('c.workspace_id', '=', 'v.workspace_id'),
      )
      .select(['v.id', 'v.verdict', 'c.claim'])
      .where('f.workspace_id', '=', scope.workspaceId)
      .where('f.project_id', '=', scope.projectId)
      .where('f.audit_id', '=', auditId)
      .execute(),
    alertedSubjects(db, scope, { rule: 'contradicted_fact', sourceId: auditId }),
  ]);
  const overrides = await newestOverrides(
    db,
    scope.workspaceId,
    verdicts.map((verdict) => verdict.id),
  );
  const fresh = verdicts.filter(
    (verdict) =>
      (overrides.get(verdict.id)?.verdict ?? verdict.verdict) === 'contradicted' &&
      !alerted.has(verdict.id),
  );
  if (!fresh.length) return [];
  const subjects = fresh.map((verdict) => verdict.id);
  return [
    {
      sourceKind: 'audit',
      sourceId: auditId,
      dedupeKey: subjectKey('contradicted_fact', auditId, subjects),
      subjectIds: subjects,
      detail: {
        kind: 'contradicted_fact',
        audit_id: auditId,
        names: listedNames(fresh.map((verdict) => verdict.claim)),
        total: fresh.length,
        threshold: rule.threshold,
      },
    },
  ];
}

export async function perceptionFindings(
  db: Database,
  scope: ProjectScope,
  input: { audit: Audit; rules: Rules },
): Promise<Finding[]> {
  const [sentiment, contradictions] = await Promise.all([
    sentimentFindings(db, scope, input),
    contradictionFindings(db, scope, input),
  ]);
  return [...sentiment, ...contradictions];
}
