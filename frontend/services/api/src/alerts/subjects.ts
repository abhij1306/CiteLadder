import type { AlertRuleKind } from '@citeladder/contracts/alerts';
import { z } from 'zod';

import { policy } from '../config.ts';
import { fingerprint } from '../crypto-text.ts';
import type { Database } from '../db/database.ts';
import type { ProjectScope } from '../projects/brand-profile.ts';
import { compareText } from '../text-order.ts';
import type { EffectiveRule } from './settings.ts';

const subjectIds = z.array(z.string());

export type Rules = ReadonlyMap<AlertRuleKind, EffectiveRule>;

export function ruleOn(rules: Rules, kind: AlertRuleKind): EffectiveRule | null {
  const rule = rules.get(kind);
  return rule?.enabled ? rule : null;
}

export async function alertedSubjects(
  db: Database,
  scope: ProjectScope,
  alert: { rule: AlertRuleKind; sourceId: string },
): Promise<Set<string>> {
  const rows = await db
    .selectFrom('alerts')
    .select('subject_ids')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('rule_kind', '=', alert.rule)
    .where('source_id', '=', alert.sourceId)
    .execute();
  return new Set(rows.flatMap((row) => subjectIds.parse(row.subject_ids)));
}

export function subjectKey(rule: AlertRuleKind, sourceId: string, subjects: readonly string[]) {
  return `${rule}:${sourceId}:${fingerprint([...subjects].sort(compareText))}`;
}

export function listedNames(names: readonly string[]): string[] {
  return [...new Set(names)].sort(compareText).slice(0, policy.alerts.max_names_listed);
}

export function points(value: number): number {
  return Math.round(value * 10) / 10;
}
