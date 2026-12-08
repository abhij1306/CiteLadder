import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { ApiError, notFound } from '../errors.ts';
import type { ParamSpecs } from '../http/params.ts';
import { InvalidCursorError } from '../http/keyset-cursor.ts';
import { resolvedRuns } from '../visibility/dashboard.ts';
import {
  AnalysisNotFoundError,
  TrendQueryError,
  type RunSelection,
} from '../visibility/selection.ts';

export const PROJECT_PATH = {
  project_id: { scalar: { kind: 'uuid' }, required: true, description: 'The project ID.' },
} as const;
const COHORT_TEXT =
  'Which prompts to count: `core` (unbranded), `comparison` (the brand against competitors) or `all` (the answers of both, counted as one set).';
export const COHORT = {
  scalar: { kind: 'literal', values: ['core', 'comparison', 'all'] },
  default: 'core',
  description: COHORT_TEXT,
} as const;
export const cohortFilter = (omitted: string) =>
  ({ scalar: COHORT.scalar, description: `${COHORT_TEXT} ${omitted}` }) as const;
export const ENGINE = {
  scalar: { kind: 'str' },
  description: 'Only answers from this logical engine, such as `chatgpt`. Omitted: every engine.',
} as const;
export const MARKET = {
  market: {
    scalar: { kind: 'uuid' },
    description:
      "The measurement market's ID. Omitted: the project's default market. A named run implies its own market.",
  },
} as const satisfies ParamSpecs;
export const RUNS = {
  audit_id: {
    scalar: { kind: 'uuid' },
    description: 'One measurement run (audit) to read. It must belong to the project.',
  },
  audit_ids: {
    scalar: { kind: 'uuid' },
    list: true,
    description:
      'Several runs read together; repeat the parameter. Each must belong to the project and have finished measuring.',
  },
  ...MARKET,
} as const satisfies ParamSpecs;
export const WINDOW = {
  from_at: {
    scalar: { kind: 'datetime' },
    alias: 'from',
    description: 'Only runs completed at or after this time (ISO 8601).',
  },
  to_at: {
    scalar: { kind: 'datetime' },
    alias: 'to',
    description: 'Only runs completed at or before this time (ISO 8601).',
  },
} as const satisfies ParamSpecs;
export const TOPIC = {
  topic: {
    scalar: { kind: 'uuid' },
    description:
      "Only answers to prompts filed under this topic when their run froze them. Moving a prompt later doesn't change past runs.",
  },
} as const satisfies ParamSpecs;
export const PERSONA = {
  persona: {
    scalar: { kind: 'str', minLength: 1, maxLength: policy.prompts.persona_max_chars },
    description:
      'Only answers to prompts written for this persona when their run froze them. Prompts without a persona are not applicable to a persona and never count as zero.',
  },
} as const satisfies ParamSpecs;
export const LIMIT = {
  scalar: { kind: 'int', ge: 1, le: policy.visibility.evidence_max_limit },
  default: policy.visibility.evidence_default_limit,
  description: 'The most rows to return on this page.',
} as const;
export const CURSOR = {
  scalar: { kind: 'str', maxLength: 2048 },
  description: "The previous page's `next_cursor`. Omitted: the first page.",
} as const;
export const BASELINE_ID = {
  scalar: { kind: 'uuid' },
  description:
    'An earlier run to compare against. Omitted: the previous run with the same measurement context.',
} as const;
export const SELECTION_MODE = {
  scalar: { kind: 'literal', values: ['latest', 'run', 'range'] },
  description:
    "`latest`: the market's newest finished run. `run`: the run named by `audit_id`. `range`: the runs of one configuration between `from` and `to`.",
} as const;
export const CONFIGURATION_KEY = {
  scalar: { kind: 'str' },
  description:
    'With `range`: which measurement configuration to read when the period mixes several. Omitted: the one measured most recently, preferring whole prompt sets.',
} as const;
export const BASELINE_RUNS = {
  scalar: { kind: 'uuid' },
  list: true,
  description:
    'Runs to compare the selection against; repeat the parameter. Omitted: no comparison, or the previous comparable run where the read picks one.',
} as const;
export const MAX_URL_LENGTH = 8192;
export const EVIDENCE_FILTERS = {
  outcome: {
    scalar: { kind: 'literal', values: ['brand_absent', 'uncited', 'competitor_gap'] },
    description:
      '`brand_absent`: answers that did not name the brand. `uncited`: named it without citing its site. `competitor_gap`: named `competitor` but not the brand (needs `competitor`).',
  },
  competitor: {
    scalar: { kind: 'str', maxLength: 255 },
    description: 'Only answers that named this tracked competitor, by its name.',
  },
  domain: {
    scalar: { kind: 'str', maxLength: 255 },
    description: 'Only answers that cited this domain.',
  },
  url: {
    scalar: { kind: 'str', maxLength: MAX_URL_LENGTH },
    description: 'Only answers that cited this exact URL.',
  },
  prompt_id: { scalar: { kind: 'uuid' }, description: 'Only answers to this prompt.' },
} as const satisfies ParamSpecs;

export const family = { family: 'visibility', authorize: 'active-project' } as const;

const UNMEASURED_CODES = {
  not_measured: 'visibility_not_measured',
  metrics_pending: 'visibility_metrics_pending',
} as const;

export async function selectionErrors<T>(
  read: () => Promise<T>,
  missing: () => ApiError = () => notFound('Audit'),
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof AnalysisNotFoundError) {
      if (error.reason === 'not_found') throw missing();
      throw new ApiError(404, error.message, { code: UNMEASURED_CODES[error.reason] });
    }
    if (error instanceof TrendQueryError || error instanceof InvalidCursorError)
      throw new ApiError(422, error.message);
    throw error;
  }
}

type SelectionQuery = {
  market: string | null;
  audit_id: string | null;
  audit_ids: string[] | null;
  engine: string | null;
  cohort: string;
  from_at: RunSelection['fromAt'];
  to_at: RunSelection['toAt'];
  topic?: string | null;
  persona?: string | null;
};

export const marketScope = (
  workspaceId: string,
  projectId: string,
  query: { market: string | null; topic?: string | null; persona?: string | null },
) => ({
  workspaceId,
  projectId,
  marketId: query.market,
  topicId: query.topic ?? null,
  persona: query.persona ?? null,
});

export function runSelection(
  workspaceId: string,
  projectId: string,
  query: SelectionQuery,
): RunSelection {
  return {
    workspaceId,
    projectId,
    marketId: query.market,
    auditId: query.audit_id,
    auditIds: query.audit_ids,
    logicalEngine: query.engine,
    cohort: query.cohort,
    fromAt: query.from_at,
    toAt: query.to_at,
    topicId: query.topic ?? null,
    persona: query.persona ?? null,
  };
}

export const RESOLVED_SELECTION = {
  selection_mode: {
    ...SELECTION_MODE,
    description: `${SELECTION_MODE.description} The read resolves the runs, and the comparison baseline, as \`GET /visibility\` does with the same parameters. Omitted: the runs named by \`audit_id\` or \`audit_ids\`.`,
  },
  configuration_key: CONFIGURATION_KEY,
  baseline_id: BASELINE_ID,
} as const satisfies ParamSpecs;

type ResolvedQuery = SelectionQuery & {
  selection_mode: 'latest' | 'run' | 'range' | null;
  configuration_key: string | null;
  baseline_id: string | null;
  baseline_audit_ids?: string[] | null;
};

export async function resolvedRunSelection(
  db: Database,
  scope: { workspaceId: string; projectId: string; compare: boolean },
  query: ResolvedQuery,
): Promise<{ selection: RunSelection; baselineAuditIds: string[] | null }> {
  const named = runSelection(scope.workspaceId, scope.projectId, query);
  const mode = query.selection_mode;
  if (mode === null)
    return { selection: named, baselineAuditIds: query.baseline_audit_ids ?? null };
  if (query.audit_ids?.length || query.baseline_audit_ids?.length)
    throw new TrendQueryError(
      'With selection_mode the read resolves its runs and baseline: omit audit_ids and baseline_audit_ids',
    );
  const runs = await resolvedRuns(db, marketScope(scope.workspaceId, scope.projectId, query), {
    auditId: query.audit_id,
    logicalEngine: query.engine,
    baselineId: query.baseline_id,
    selectionMode: mode,
    fromAt: query.from_at,
    toAt: query.to_at,
    configurationKey: query.configuration_key,
    cohort: query.cohort,
    compare: scope.compare,
  });
  return {
    selection: {
      ...named,
      marketId: null,
      auditId: runs.auditId,
      auditIds: runs.auditIds,
      fromAt: null,
      toAt: null,
    },
    baselineAuditIds: runs.baselineAuditIds,
  };
}

export const PERCEPTION_SELECTION = {
  ...RUNS,
  engine: ENGINE,
  cohort: COHORT,
  ...WINDOW,
} as const satisfies ParamSpecs;
