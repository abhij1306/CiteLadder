import { searchCitationMatchRequestSchema } from '@citeladder/contracts/search-intelligence-requests';
import { z } from 'zod';
import { policy, type ServiceConfig } from '../config.ts';
import { resolveSettingSpec } from '../config/settings.ts';
import { WorkspaceScope } from '../db/workspace-scope.ts';
import { ApiError, notFound } from '../errors.ts';
import { preferencesBody, reviewBody } from '../routes/search-intelligence-contracts.ts';
import { deriveCitationMatches } from '../search-intelligence/citations.ts';
import { createReview } from '../search-intelligence/reviews.ts';
import { cancelRun, confirmRun, savePreferences } from '../search-intelligence/runs.ts';
import {
  changeKind,
  comparedRows,
  MEMBER_RUN,
  MEMBER_WRITE,
  minuteOf,
  plural,
  type PreviewContext,
} from './kind.ts';
import {
  frozenRows,
  preferenceRows,
  researchProject,
  reviewRows,
  savedPreferences,
} from './research-preview.ts';

type Scope = Readonly<{ workspaceId: string; projectId: string }>;

const RESEARCH = { label: 'Open Keyword research', path: '/search-intelligence' };
const FINISHED = new Set(['succeeded', 'failed', 'cancelled', 'partial', 'uncertain']);
const research = (scope: Scope) => ({
  workspace: new WorkspaceScope(scope.workspaceId),
  projectId: scope.projectId,
});
const encryptionKey = (config: ServiceConfig) =>
  String(resolveSettingSpec(policy.settings.encryption_key, config.settings));
const runPayload = z.strictObject({ run_id: z.uuid() });

async function projectRun(context: PreviewContext, runId: string) {
  const run = await context.db
    .selectFrom('search_intelligence_runs')
    .select([
      'status',
      'confirmed_at',
      'created_at',
      'credential_source',
      'estimated_cost_usd',
      'planned_calls',
      'planned_rows',
      'frozen_scope',
    ])
    .where('workspace_id', '=', context.workspaceId)
    .where('project_id', '=', context.projectId)
    .where('id', '=', runId)
    .executeTakeFirst();
  if (!run) throw notFound('Run');
  return run;
}

async function citationSources(
  context: PreviewContext,
  payload: z.output<typeof searchCitationMatchRequestSchema>,
) {
  const [dataset, audits] = await Promise.all([
    context.db
      .selectFrom('search_intelligence_datasets')
      .select(['target_domain', 'comparison_origin', 'unique_rows_saved', 'created_at'])
      .where('workspace_id', '=', context.workspaceId)
      .where('project_id', '=', context.projectId)
      .where('id', '=', payload.backlink_dataset_id)
      .executeTakeFirstOrThrow(),
    context.db
      .selectFrom('audits')
      .select(['created_at', 'status'])
      .where('workspace_id', '=', context.workspaceId)
      .where('project_id', '=', context.projectId)
      .where('id', 'in', payload.audit_ids)
      .orderBy('created_at', 'desc')
      .execute(),
  ]);
  return [
    {
      label: 'Referring domains',
      value: `${dataset.comparison_origin || dataset.target_domain}, ${plural(dataset.unique_rows_saved, 'domain')}, saved ${minuteOf(dataset.created_at)}`,
    },
    ...audits.map((audit) => ({
      label: 'Audit',
      value: `${minuteOf(audit.created_at)}, ${audit.status}`,
    })),
  ];
}

function runSpend(run: Awaited<ReturnType<typeof projectRun>>) {
  if (run.planned_calls === 0) return 'Nothing: every dataset is reused from a recent run';
  return `${plural(run.planned_calls, 'DataForSEO call')} on your own DataForSEO key, about $${Number(run.estimated_cost_usd).toFixed(2)}`;
}

const started = (run: { created_at: Date }) => ({
  label: 'Reviewed',
  value: run.created_at.toISOString().slice(0, 16),
});

export const researchKinds = {
  create_keyword_review: changeKind({
    permission: MEMBER_RUN,
    purpose: 'quote a Keyword research run; spends nothing, and only confirm_keyword_run starts it',
    payload: reviewBody,
    async live(trx, config, actor, change, payload) {
      await createReview(
        trx,
        research({ workspaceId: actor.workspaceId, projectId: change.projectId }),
        actor.userId,
        change.id,
        payload,
        encryptionKey(config),
        { resolve: (target) => Promise.resolve(target) },
      );
    },
    async execute(db, config, actor, change, payload) {
      const run = await createReview(
        db,
        research({ workspaceId: actor.workspaceId, projectId: change.projectId }),
        actor.userId,
        change.id,
        payload,
        encryptionKey(config),
      );
      return {
        summary: `Quoted the Keyword research run: ${run.planned_calls} calls. Nothing is spent until it is confirmed.`,
        run: { id: run.id },
      };
    },
    async preview(context, payload) {
      return {
        title: `Quote Keyword research for ${plural(payload.datasets.length, 'dataset')}`,
        rows: await reviewRows(context, payload),
        spend: null,
        opens: null,
      };
    },
  }),
  confirm_keyword_run: changeKind({
    permission: MEMBER_RUN,
    purpose:
      'start a quoted Keyword research run; holds its AI credits (or uses the workspace DataForSEO key) when confirmed',
    payload: runPayload,
    async execute(trx, _config, actor, change, payload) {
      const run = await confirmRun(
        trx,
        research({ workspaceId: actor.workspaceId, projectId: change.projectId }),
        payload.run_id,
      );
      return {
        summary: 'Started the Keyword research run. It runs on its own.',
        run: { id: run.id },
      };
    },
    async preview(context, payload) {
      const run = await projectRun(context, payload.run_id);
      if (run.confirmed_at) throw new ApiError(409, 'This run was already confirmed');
      return {
        title: 'Start a Keyword research run',
        rows: [
          started(run),
          ...(await frozenRows(context, run.frozen_scope)),
          { label: 'Provider calls', value: String(run.planned_calls) },
          { label: 'Rows', value: String(run.planned_rows) },
        ],
        spend: runSpend(run),
        opens: RESEARCH,
      };
    },
  }),
  cancel_keyword_run: changeKind({
    permission: MEMBER_RUN,
    purpose: 'stop a queued or running Keyword research run; rows already saved are kept',
    payload: runPayload,
    async execute(trx, _config, actor, change, payload) {
      await cancelRun(
        trx,
        research({ workspaceId: actor.workspaceId, projectId: change.projectId }),
        payload.run_id,
      );
      return { summary: 'The Keyword research run was cancelled.' };
    },
    async preview(context, payload) {
      const run = await projectRun(context, payload.run_id);
      if (FINISHED.has(run.status)) throw new ApiError(409, 'This run already finished');
      return {
        title: 'Cancel a Keyword research run',
        rows: [started(run), { label: 'Status', value: run.status }],
        spend: null,
        opens: null,
      };
    },
  }),
  save_keyword_preferences: changeKind({
    permission: MEMBER_WRITE,
    purpose:
      'save the Keyword research defaults: research scope, owned site, competitors, market, reuse of recent data and list depths',
    payload: preferencesBody,
    async execute(trx, _config, actor, change, payload) {
      await savePreferences(
        trx,
        research({ workspaceId: actor.workspaceId, projectId: change.projectId }),
        payload,
      );
      return { summary: 'Saved the Keyword research defaults.' };
    },
    async preview(context, payload) {
      const saved = await researchProject(context);
      return {
        title: 'Save Keyword research defaults',
        rows: comparedRows({
          now: preferenceRows(saved, savedPreferences(saved)),
          after: preferenceRows(saved, payload),
        }),
        spend: null,
        opens: null,
      };
    },
  }),
  derive_citation_matches: changeKind({
    permission: MEMBER_WRITE,
    purpose:
      'match a published referring-domain dataset against the citations of chosen audits, saved as a new dataset',
    payload: searchCitationMatchRequestSchema,
    async execute(trx, _config, actor, change, payload) {
      const dataset = await deriveCitationMatches(
        trx,
        research({ workspaceId: actor.workspaceId, projectId: change.projectId }),
        payload.backlink_dataset_id,
        payload.audit_ids,
      );
      return {
        summary: `Saved ${plural(dataset.unique_rows_saved, 'citation match', 'citation matches')}.`,
        matches: dataset.unique_rows_saved,
      };
    },
    async preview(context, payload, rehearse) {
      const { matches } = await rehearse();
      return {
        title: 'Match referring domains to cited sources',
        rows: [
          ...(await citationSources(context, payload)),
          { label: 'Matches', value: String(matches) },
        ],
        spend: null,
        opens: null,
      };
    },
  }),
};
