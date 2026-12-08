import type { Database } from '../db/database.ts';
import type { ProjectScope } from '../projects/brand-profile.ts';
import { taskProject, type Executor } from '../queue/executor.ts';
import { auditFindings } from './audit-findings.ts';
import type { Finding } from './detail.ts';
import { emitFindings } from './emit.ts';
import { crawlFindings, crawlLogFindings } from './ops-findings.ts';
import { effectiveRules } from './settings.ts';
import type { Rules } from './subjects.ts';
import { evaluationSourceSchema, type EvaluationSource } from './triggers.ts';

function findings(
  db: Database,
  scope: ProjectScope,
  input: { source: EvaluationSource; rules: Rules },
): Promise<Finding[]> {
  const { source, rules } = input;
  switch (source.source_kind) {
    case 'audit':
      return auditFindings(db, scope, { auditId: source.source_id, phase: source.phase, rules });
    case 'site_crawl':
      return crawlFindings(db, scope, { crawlId: source.source_id, rules });
    case 'crawl_logs':
      return crawlLogFindings(db, scope, rules);
    default: {
      const unhandled: never = source;
      return unhandled;
    }
  }
}

export async function evaluateAlerts(
  db: Database,
  scope: ProjectScope,
  source: EvaluationSource,
): Promise<string[]> {
  const rules = await effectiveRules(db, scope);
  return emitFindings(db, scope, await findings(db, scope, { source, rules }));
}

export const alertEvaluation: Executor = async (task, { db }) => {
  const scope = { workspaceId: task.workspace_id, projectId: await taskProject(db, task) };
  await evaluateAlerts(db, scope, evaluationSourceSchema.parse(task.payload));
};
