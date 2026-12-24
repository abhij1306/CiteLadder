import { z } from 'zod';
import { auditRuntime } from '../audits/config.ts';
import { auditLaunchDraft, auditLaunchInput } from '../audits/inputs.ts';
import { createRepairAudit, repairInput } from '../audits/repair.ts';
import { scheduleCreate, scheduleUpdate } from '../audits/schedule-inputs.ts';
import { readSchedule } from '../audits/schedules.ts';
import { AUDITS_CANCEL, AUDITS_RUN, cancelAudit, launchAudit } from '../commands/audits.ts';
import {
  createSchedule,
  deleteSchedule,
  SCHEDULES_WRITE,
  updateSchedule,
} from '../commands/schedules.ts';
import { notFound } from '../errors.ts';
import {
  changeKind,
  comparedRows,
  countOf,
  given,
  MEMBER_RUN,
  PERMANENT,
  plural,
  ROW_COUNT,
  rowsOf,
  words,
  type PreviewContext,
} from './kind.ts';
import {
  cadenceText,
  launchEstimate,
  marketNames,
  scheduleRows,
  scheduleSpend,
} from './audit-preview.ts';
import { promptSetName, promptTexts } from './prompt-kinds.ts';

const RUNS = { label: 'Open Runs', path: '/runs' };

async function projectAudit(
  db: PreviewContext['db'],
  scope: Omit<PreviewContext, 'db' | 'config'>,
  auditId: string,
) {
  const audit = await db
    .selectFrom('audits')
    .select(['id', 'created_at', 'status'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', auditId)
    .executeTakeFirst();
  if (!audit) throw notFound('Audit');
  return audit;
}

const scheduleOf = (context: PreviewContext, id: string) =>
  readSchedule(context.db, { workspaceId: context.workspaceId, projectId: context.projectId }, id);

async function chosenAnswers(context: PreviewContext, taskIds: readonly string[]) {
  if (!taskIds.length) return [];
  const tasks = await context.db
    .selectFrom('audit_tasks')
    .select(['logical_engine', 'prompt_text', 'repetition'])
    .where('workspace_id', '=', context.workspaceId)
    .where('project_id', '=', context.projectId)
    .where('id', 'in', taskIds)
    .orderBy('randomized_position')
    .execute();
  return tasks.map(
    (task) => `${task.logical_engine}, repetition ${task.repetition + 1}: ${task.prompt_text}`,
  );
}

async function repairSpend(
  context: PreviewContext,
  rehearsed: { audit: { id: string; created: boolean } },
) {
  if (!rehearsed.audit.created) return 'Nothing new: these answers are already queued';
  const tasks = await context.db
    .selectFrom('audit_tasks')
    .select('id')
    .where('workspace_id', '=', context.workspaceId)
    .where('audit_id', '=', rehearsed.audit.id)
    .execute();
  return `${plural(tasks.length, 'prompt run')} for ${plural(tasks.length, 'answer')}, with your own provider keys`;
}

export const auditKinds = {
  launch_audit: changeKind({
    permission: AUDITS_RUN,
    purpose:
      'launch an audit of a prompt set or chosen prompts on given engines; spends prompt runs when confirmed',
    payload: z.strictObject({ request: auditLaunchInput }),
    draft: {
      schema: z.strictObject({ request: auditLaunchDraft }),
      async complete(context, draft) {
        const estimated = await launchEstimate(context, draft.request);
        return { request: { ...draft.request, max_attempts: estimated.maximum_attempt_count } };
      },
    },
    async execute(trx, config, actor, change, payload) {
      const audits = await launchAudit(trx, config, actor, change.projectId, payload.request);
      const launched =
        audits.length === 1 ? 'the audit' : `${audits.length} audits, one per market`;
      return {
        summary: `Launched ${launched}. Queued; runs start shortly.`,
        audits: audits.map((audit) => ({
          id: audit.id,
          status: audit.status,
          market: audit.market,
        })),
      };
    },
    async preview(context, payload) {
      const { request } = payload;
      const setId = request.prompt_ids.length ? null : request.prompt_set_id;
      const estimated = await launchEstimate(context, request);
      const markets = await marketNames(context, request.market_ids);
      return {
        title:
          estimated.market_count === 1
            ? 'Launch an audit'
            : `Launch ${estimated.market_count} audits, one per market`,
        rows: [
          ...given('Prompt set', setId && (await promptSetName(context, setId))),
          { label: 'Prompts', value: String(estimated.prompt_count) },
          ...rowsOf('Prompt', await promptTexts(context, request.prompt_ids)),
          ...(request.audit_scope === 'brand'
            ? []
            : [{ label: 'Type', value: 'Commerce prompts' }]),
          { label: 'Engines', value: request.engines.join(', ') },
          { label: 'Markets', value: markets.join(', ') },
          ...given('Benchmark mode', request.benchmark_mode && words(request.benchmark_mode)),
          { label: 'Repetitions', value: String(estimated.repetition_count) },
          ...given('Order seed', request.random_seed),
          { label: 'Answers', value: String(estimated.execution_count) },
        ],
        spend: `Up to ${plural(estimated.execution_count, 'prompt run')}, in at most ${plural(payload.request.max_attempts, 'provider attempt')}`,
        opens: RUNS,
      };
    },
  }),
  cancel_audit: changeKind({
    permission: AUDITS_CANCEL,
    purpose:
      'stop a queued or running audit; answers so far are kept (read_visibility_overview view runs)',
    payload: z.strictObject({ audit_id: z.uuid() }),
    async execute(trx, _config, actor, change, payload) {
      await cancelAudit(trx, actor, change.projectId, payload.audit_id);
      return { summary: 'The audit was cancelled.' };
    },
    async preview(context, payload) {
      const audit = await context.db
        .selectFrom('audits')
        .select(['status', 'created_at'])
        .where('workspace_id', '=', context.workspaceId)
        .where('project_id', '=', context.projectId)
        .where('id', '=', payload.audit_id)
        .executeTakeFirst();
      return {
        title: 'Cancel an audit',
        rows: audit
          ? [
              { label: 'Started', value: audit.created_at.toISOString().slice(0, 16) },
              { label: 'Status', value: audit.status },
            ]
          : [],
        spend: null,
        opens: RUNS,
      };
    },
  }),
  schedule: changeKind({
    permission: SCHEDULES_WRITE,
    purpose: 'create a recurring audit schedule for a prompt set',
    payload: z.strictObject({ schedule: scheduleCreate }),
    async execute(trx, _config, actor, change, payload) {
      const schedule = await createSchedule(trx, actor, change.projectId, payload.schedule);
      return {
        summary: `Created a ${schedule.cadence} audit schedule.`,
        schedule: { id: schedule.id, next_run_at: schedule.next_run_at },
      };
    },
    async preview(context, payload) {
      const { schedule } = payload;
      return {
        title: 'Create an audit schedule',
        rows: await scheduleRows(context, schedule),
        spend: await scheduleSpend(context, schedule),
        opens: null,
      };
    },
  }),
  rerun_audit_failures: changeKind({
    permission: MEMBER_RUN,
    purpose:
      'run the failed answers of a finished audit again with the provider keys they used, as a new repair audit (read_visibility_overview view runs)',
    payload: z.strictObject({ audit_id: z.uuid(), filter: repairInput.default({}) }),
    async execute(trx, config, actor, change, payload) {
      const scope = { workspaceId: actor.workspaceId, projectId: change.projectId };
      await projectAudit(trx, scope, payload.audit_id);
      const repair = await createRepairAudit(
        trx,
        actor.workspaceId,
        payload.audit_id,
        payload.filter,
        auditRuntime(config.settings),
      );
      return {
        summary: repair.created
          ? 'Queued the failed answers to run again.'
          : 'These failed answers are already queued to run again.',
        audit: { id: repair.auditId, created: repair.created },
      };
    },
    async preview(context, payload, rehearse) {
      const audit = await projectAudit(context.db, context, payload.audit_id);
      return {
        title: 'Run failed answers again',
        rows: [
          { label: 'Audit started', value: audit.created_at.toISOString().slice(0, 16) },
          { label: 'Status', value: audit.status },
          ...given('Provider', payload.filter.provider),
          ...given('Engine', payload.filter.engine),
          ...rowsOf(
            'Prompt',
            payload.filter.prompt_id ? await promptTexts(context, [payload.filter.prompt_id]) : [],
          ),
          ...rowsOf('Failed answer', await chosenAnswers(context, payload.filter.task_ids ?? [])),
        ],
        spend: await repairSpend(context, await rehearse()),
        opens: RUNS,
      };
    },
  }),
  update_audit_schedule: changeKind({
    permission: SCHEDULES_WRITE,
    purpose:
      'change an audit schedule (cadence, engines, markets, timing) or pause it (enabled) (read_visibility_overview view schedules)',
    payload: z.strictObject({ schedule_id: z.uuid(), changes: scheduleUpdate }),
    async execute(trx, _config, actor, change, payload) {
      const schedule = await updateSchedule(
        trx,
        actor,
        change.projectId,
        payload.schedule_id,
        payload.changes,
      );
      return { summary: `The ${schedule.cadence} audit schedule is updated.` };
    },
    async preview(context, payload) {
      const schedule = await scheduleOf(context, payload.schedule_id);
      const after = { ...schedule, ...payload.changes };
      return {
        title: 'Change an audit schedule',
        rows: comparedRows({
          now: await scheduleRows(context, schedule),
          after: await scheduleRows(context, after),
        }),
        spend: await scheduleSpend(context, after),
        opens: null,
      };
    },
  }),
  delete_audit_schedule: changeKind({
    permission: SCHEDULES_WRITE,
    purpose:
      'delete an audit schedule; audits it already ran stay (read_visibility_overview view schedules)',
    payload: z.strictObject({ schedule_id: z.uuid() }),
    async execute(trx, _config, actor, change, payload) {
      await deleteSchedule(trx, actor, change.projectId, payload.schedule_id);
      return { summary: 'Deleted the audit schedule.' };
    },
    async preview(context, payload) {
      const schedule = await scheduleOf(context, payload.schedule_id);
      const ran = await countOf(
        context.db
          .selectFrom('audits')
          .select(ROW_COUNT)
          .where('workspace_id', '=', context.workspaceId)
          .where('schedule_id', '=', schedule.id)
          .executeTakeFirst(),
      );
      return {
        title: 'Delete an audit schedule',
        rows: [
          { label: 'Prompt set', value: await promptSetName(context, schedule.prompt_set_id) },
          { label: 'Cadence', value: cadenceText(schedule) },
          { label: 'Audits it ran', value: `${ran}, kept` },
          PERMANENT,
        ],
        spend: null,
        opens: null,
      };
    },
  }),
};
