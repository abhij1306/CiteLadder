import type { z } from 'zod';
import type { auditScheduleSchema } from '@citeladder/contracts/audits';
import { auditRuntime } from '../audits/config.ts';
import { estimateAudit } from '../audits/estimate.ts';
import type { auditLaunchDraft } from '../audits/inputs.ts';
import { policy } from '../config.ts';
import { ApiError } from '../errors.ts';
import { listMarkets, type MarketId } from '../projects/markets.ts';
import { activeKeywords } from '../rank-tracking/keywords.ts';
import { countOf, given, plural, ROW_COUNT, words, type PreviewContext } from './kind.ts';
import { promptSetName } from './prompt-kinds.ts';

type LaunchRequest = z.output<typeof auditLaunchDraft>;
export type ScheduleTerms = Pick<
  z.output<typeof auditScheduleSchema>,
  | 'prompt_set_id'
  | 'audit_scope'
  | 'cadence'
  | 'interval_minutes'
  | 'timezone'
  | 'engines'
  | 'market_ids'
  | 'repetitions'
  | 'benchmark_mode'
  | 'enabled'
  | 'next_run_at'
>;
const scopeOf = ({ workspaceId, projectId }: PreviewContext) => ({ workspaceId, projectId });

export function launchEstimate(
  context: PreviewContext,
  request: Pick<LaunchRequest, 'engines' | 'market_ids'> &
    Partial<Pick<LaunchRequest, 'prompt_set_id' | 'prompt_ids' | 'repetitions'>>,
) {
  return estimateAudit(
    context.db,
    context.workspaceId,
    {
      prompt_set_id: request.prompt_set_id ?? null,
      prompt_ids: request.prompt_ids ?? [],
      engines: request.engines,
      repetitions: request.repetitions ?? null,
      market_ids: request.market_ids,
      project_id: context.projectId,
    },
    auditRuntime(context.config.settings),
  );
}

export async function marketNames(context: PreviewContext, ids: readonly MarketId[]) {
  const markets = new Map(
    (await listMarkets(context.db, scopeOf(context))).map((market) => [market.id, market.label]),
  );
  return ids.map((id) => markets.get(id) ?? 'Unknown market');
}

const DAY_MINUTES = 1440;
function everyMinutes(minutes: number) {
  const every = (count: number, unit: string) =>
    count === 1 ? `Every ${unit}` : `Every ${plural(count, unit)}`;
  if (minutes % DAY_MINUTES === 0) return every(minutes / DAY_MINUTES, 'day');
  return minutes % 60 === 0 ? every(minutes / 60, 'hour') : every(minutes, 'minute');
}

export function cadenceText(schedule: Pick<ScheduleTerms, 'cadence' | 'interval_minutes'>) {
  return schedule.interval_minutes === null
    ? words(schedule.cadence)
    : everyMinutes(schedule.interval_minutes);
}

function nextRun(schedule: ScheduleTerms) {
  if (!schedule.enabled) return 'None while paused';
  if (schedule.next_run_at === null) return 'Right away';
  return `${new Date(schedule.next_run_at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

const SCOPES: Record<ScheduleTerms['audit_scope'], string> = {
  brand: 'Brand prompts',
  commerce: 'Commerce prompts',
  probe: 'Market probe',
  rank: 'Rank check',
};

export async function scheduleRows(context: PreviewContext, schedule: ScheduleTerms) {
  const common = [
    { label: 'Runs', value: cadenceText(schedule) },
    { label: 'Timezone', value: schedule.timezone },
    { label: 'Next run', value: nextRun(schedule) },
    { label: 'State', value: schedule.enabled ? 'On' : 'Paused' },
  ];
  if (schedule.audit_scope === 'rank') return [{ label: 'Type', value: SCOPES.rank }, ...common];
  const markets = await marketNames(context, schedule.market_ids);
  const usual = auditRuntime(context.config.settings).audits.audit_repetitions;
  return [
    { label: 'Type', value: SCOPES[schedule.audit_scope] },
    { label: 'Prompt set', value: await promptSetName(context, schedule.prompt_set_id) },
    ...common,
    { label: 'Engines', value: schedule.engines.join(', ') },
    { label: 'Markets', value: markets.join(', ') },
    {
      label: 'Repetitions',
      value: schedule.repetitions === null ? `Default, ${usual}` : String(schedule.repetitions),
    },
    ...given('Benchmark mode', schedule.benchmark_mode && words(schedule.benchmark_mode)),
  ];
}

async function auditSpend(context: PreviewContext, schedule: ScheduleTerms) {
  const estimated = await launchEstimate(context, schedule);
  return `Up to ${plural(estimated.execution_count, 'prompt run')} each run, in at most ${plural(estimated.maximum_attempt_count, 'provider attempt')}, with today’s prompts`;
}

async function rankSpend(context: PreviewContext) {
  const keywords = await countOf(
    activeKeywords(context.db, scopeOf(context)).select(ROW_COUNT).executeTakeFirst(),
  );
  return `Up to ${plural(keywords, 'rank check')} each run, one per tracked keyword and market`;
}

function runSpend(context: PreviewContext, schedule: ScheduleTerms) {
  return schedule.audit_scope === policy.rank_tracking.audit_scope
    ? rankSpend(context)
    : auditSpend(context, schedule);
}

export async function scheduleSpend(context: PreviewContext, schedule: ScheduleTerms) {
  if (!schedule.enabled) return 'Nothing while it is paused';
  try {
    return await runSpend(context, schedule);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status >= 500) throw error;
    return `No amount can be given now: ${error.message}`;
  }
}
