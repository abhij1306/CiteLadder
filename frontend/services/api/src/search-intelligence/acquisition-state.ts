import { sql, type Selectable } from 'kysely';
import type { Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import type { QueueTask } from '../queue/task-queue.ts';
import type { ProviderConnections, SearchIntelligenceDatasets } from '../generated/db-schema.ts';
import { runConnection } from './credentials.ts';
import { datasetKind, pageEstimateMicrousd, si } from './requests.ts';
import { normalizeResponse } from './normalization.ts';
import type { ResearchResponse } from './live.ts';
import type { ProviderError } from '../providers/errors.ts';
import { isDataError } from '../db/errors.ts';
import { memberCan } from '../auth/workspace.ts';
import { announceEvidence } from '../opportunities/evidence-announcement.ts';
import {
  costUpdate,
  failedCost,
  failureStates,
  money,
  rejectedCost,
  retryAt,
  stoppedRun,
  uncertainRun,
} from './acquisition-costs.ts';
import { newAttempt, newCall, newDataset, newRows, publishedPage } from './acquisition-rows.ts';
import { plannedPages, type ResearchPlan } from './plan.ts';
import { fitsIndexKey } from '../db/index-key.ts';
import {
  callDataset,
  type CallState as Call,
  callState,
  callsQuery,
  endedTask,
  latestDispatch,
  ownedTask,
  priorOutcome,
  type RunState as Run,
  runDatasets,
  runQuery,
  scopedDataset,
} from './acquisition-reads.ts';

const KEYWORD_EVIDENCE_KINDS = new Set(['missing_keywords', 'ranking_keywords', 'shared_keywords']);

type Dataset = Selectable<SearchIntelligenceDatasets>;
export type PreparedResearch =
  | { action: 'stop' | 'next' | 'closed' }
  | {
      action: 'dispatch' | 'publish';
      run: Run;
      call: Call;
      dataset: Dataset;
      ordinal: number;
      connection: Selectable<ProviderConnections>;
    };
const terminal = new Set(['succeeded', 'failed', 'partial', 'cancelled', 'uncertain']);

export class AcquisitionState {
  readonly db: Database;
  readonly task: QueueTask;
  readonly runId: string;
  readonly projectId: string;
  constructor(db: Database, task: QueueTask, runId: string) {
    if (!task.project_id) throw new Error('Search Intelligence task has no project');
    this.db = db;
    this.task = task;
    this.runId = runId;
    this.projectId = task.project_id;
  }
  run(db = this.db) {
    return runQuery(db, this);
  }
  calls(db = this.db) {
    return callsQuery(db, this);
  }
  async plan(db = this.db) {
    const { call_plan: plan } = await this.run(db)
      .clearSelect()
      .select('call_plan')
      .executeTakeFirstOrThrow();
    return plannedPages(plan);
  }
  owned(db: Database) {
    return ownedTask(db, this);
  }
  terminalTask(db: Database) {
    return endedTask(db, this);
  }
  async connection(db: Database, run: Run) {
    if (!(await memberCan(db, run.workspace_id, run.actor_user_id, 'run'))) return undefined;
    return runConnection(db, run);
  }
  start(at = new Date()) {
    return this.db.transaction().execute(async (trx) => {
      const run = await this.run(trx).forUpdate().executeTakeFirst();
      if (!run || terminal.has(run.status) || !(await this.owned(trx))) return null;
      const priced = run.pricing_version === si.price_version;
      if (!priced || !run.confirmed_at || !(await this.connection(trx, run))) {
        await this.stopRun(trx, run, priced ? 'connection_changed' : 'pricing_changed', at);
        return null;
      }
      await trx
        .updateTable('search_intelligence_runs')
        .set({ status: 'running', updated_at: at })
        .where('id', '=', run.id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
      return this.plan(trx);
    });
  }
  prepare(plan: ResearchPlan, sequence: number, at = new Date()): Promise<PreparedResearch> {
    return this.db.transaction().execute(async (trx) => {
      const run = await this.run(trx).forUpdate().executeTakeFirst();
      if (run?.status !== 'running' || !(await this.owned(trx))) return { action: 'stop' };
      const connection = await this.connection(trx, run);
      if (!connection) {
        await this.stopRun(trx, run, 'connection_changed', at);
        return { action: 'stop' };
      }
      const request = record(plan.request);
      const kind = datasetKind(plan.dataset_kind);
      const dataset = await this.upsertDataset(trx, run, plan, kind, at);
      if (['published', 'failed'].includes(dataset.status)) return { action: 'closed' };
      const requestKey = `${plan.dataset_key}:${plan.page}`;
      let call = await this.calls(trx)
        .where('request_key', '=', requestKey)
        .forUpdate()
        .executeTakeFirst();
      if (!call)
        call = await trx
          .insertInto('search_intelligence_calls')
          .values(newCall({ run, datasetId: dataset.id, requestKey, sequence, plan, request, at }))
          .returning(callState)
          .executeTakeFirstOrThrow();
      if (['succeeded', 'failed', 'uncertain'].includes(call.status)) return { action: 'next' };
      const latest = await latestDispatch(trx, run, call.id);
      const pageCost = pageEstimateMicrousd(kind, Number(request.limit)) * 100;
      if (
        call.status === 'intent' &&
        money(run.provider_reported_cost_usd) + pageCost > money(run.estimated_cost_usd)
      ) {
        await this.stopRun(trx, run, 'cost_ceiling_reached', at);
        return { action: 'stop' };
      }
      if (call.status === 'dispatched' && !call.answered) {
        if (latest)
          await this.outcome(
            trx,
            call,
            latest.ordinal,
            latest.dispatched_at,
            'uncertain',
            null,
            at,
          );
        await trx
          .updateTable('search_intelligence_calls')
          .set({ status: 'uncertain', completed_at: at, error_code: 'provider_result_missing' })
          .where('id', '=', call.id)
          .where('workspace_id', '=', run.workspace_id)
          .execute();
        await trx
          .updateTable('search_intelligence_runs')
          .set(uncertainRun(run, at))
          .where('id', '=', run.id)
          .where('workspace_id', '=', run.workspace_id)
          .execute();
        await this.closeCollecting(trx, at);
        return { action: 'stop' };
      }
      return {
        action: call.status === 'dispatched' ? 'publish' : 'dispatch',
        run,
        call,
        dataset,
        ordinal: (latest?.ordinal ?? 0) + 1,
        connection,
      };
    });
  }
  async outcome(
    db: Database,
    call: Call,
    ordinal: number,
    dispatched: Date,
    status: string,
    error: ProviderError | null,
    at: Date,
  ) {
    const prior = await priorOutcome(db, call, ordinal);
    if (!prior)
      await db
        .insertInto('search_intelligence_dispatch_attempts')
        .values(newAttempt(call, { ordinal, phase: 'outcome', status, error, dispatched, at }))
        .execute();
  }
  dispatch(
    prepared: Extract<PreparedResearch, { action: 'dispatch' | 'publish' }>,
    at = new Date(),
  ) {
    return this.db.transaction().execute(async (trx) => {
      const run = await this.run(trx).forUpdate().executeTakeFirst();
      if (run?.status !== 'running' || !(await this.owned(trx))) return false;
      if (!(await this.connection(trx, run))) {
        await this.stopRun(trx, run, 'connection_changed', at);
        return false;
      }
      const call = await this.calls(trx)
        .where('id', '=', prepared.call.id)
        .where('status', '=', 'intent')
        .forUpdate()
        .executeTakeFirst();
      if (!call) return false;
      await trx
        .updateTable('search_intelligence_calls')
        .set({ status: 'dispatched', dispatched_at: at })
        .where('id', '=', call.id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
      await trx
        .insertInto('search_intelligence_dispatch_attempts')
        .values(
          newAttempt(call, {
            ordinal: prepared.ordinal,
            phase: 'dispatch',
            status: 'dispatched',
            error: null,
            dispatched: at,
            at: null,
          }),
        )
        .execute();
      return true;
    });
  }
  saveResponse(callId: string, response: ResearchResponse, at = new Date()) {
    return this.db.transaction().execute(async (trx) => {
      const run = await this.run(trx).forUpdate().executeTakeFirst();
      if (!run) return;
      const call = await this.calls(trx)
        .where('id', '=', callId)
        .where('status', 'in', ['dispatched', 'uncertain'])
        .forUpdate()
        .executeTakeFirst();
      if (!call || call.answered) return;
      await trx
        .updateTable('search_intelligence_calls')
        .set({
          sanitized_response: JSON.stringify(response.body),
          response_sha256: response.hash,
          provider_task_id: response.taskId,
          provider_reported_cost_usd: response.cost,
        })
        .where('id', '=', call.id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
      const latest = await latestDispatch(trx, run, call.id);
      if (latest)
        await this.outcome(trx, call, latest.ordinal, latest.dispatched_at, 'succeeded', null, at);
      if (['cancelled', 'uncertain', 'failed', 'partial'].includes(run.status)) {
        const { total } = await this.calls(trx)
          .clearSelect()
          .select(sql<string>`coalesce(sum(provider_reported_cost_usd), 0)`.as('total'))
          .executeTakeFirstOrThrow();
        await trx
          .updateTable('search_intelligence_runs')
          .set({ provider_reported_cost_usd: total, updated_at: at })
          .where('id', '=', run.id)
          .where('workspace_id', '=', run.workspace_id)
          .execute();
      }
    });
  }
  park(at: Date) {
    return this.db.transaction().execute(async (trx) => {
      const run = await this.run(trx).forUpdate().executeTakeFirst();
      if (run?.status !== 'running' || !(await this.owned(trx))) return;
      await trx
        .updateTable('search_intelligence_runs')
        .set({ status: 'queued', updated_at: new Date() })
        .where('id', '=', run.id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
      await trx
        .updateTable('analytics_tasks')
        .set({
          status: 'retry_wait',
          available_at: at,
          lease_owner: null,
          lease_expires_at: null,
          updated_at: new Date(),
        })
        .where('id', '=', this.task.id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
    });
  }
  publish(
    plan: ResearchPlan,
    callId: string,
    later: ResearchPlan[],
    at = new Date(),
    terminalTask = false,
  ) {
    return this.db.transaction().execute(async (trx) => {
      const run = await this.run(trx).forUpdate().executeTakeFirst();
      if (
        !run ||
        !['running', 'queued'].includes(run.status) ||
        !(terminalTask ? await this.terminalTask(trx) : await this.owned(trx))
      )
        return true;
      const call = await this.calls(trx)
        .select('sanitized_response')
        .where('id', '=', callId)
        .where('status', '=', 'dispatched')
        .forUpdate()
        .executeTakeFirst();
      if (!call?.sanitized_response) return true;
      const dataset = await callDataset(trx, run, call.dataset_id);
      const { update, missingCost, stopped } = costUpdate(run, call, at);
      await trx
        .updateTable('search_intelligence_calls')
        .set({ status: 'succeeded', completed_at: at })
        .where('id', '=', call.id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
      let normalized: ReturnType<typeof normalizeResponse>;
      try {
        normalized = normalizeResponse(dataset.dataset_kind, record(call.sanitized_response), plan);
      } catch {
        await this.failScopeViolation(trx, { run, call, dataset, update, missingCost }, at);
        return true;
      }
      let saved = dataset.unique_rows_saved;
      const rows = normalized.rows.filter(
        (row) => fitsIndexKey(row.keyword) && fitsIndexKey(row.url),
      );
      for (let offset = 0; offset < rows.length; offset += si.page_size) {
        const [inserted] = await trx // NOSONAR
          .insertInto('search_intelligence_rows')
          .values(newRows(rows.slice(offset, offset + si.page_size), dataset, call.id, at))
          .onConflict((oc) => oc.columns(['dataset_id', 'provider_row_key']).doNothing())
          .execute();
        saved += Number(inserted?.numInsertedOrUpdatedRows ?? 0n);
      }
      const dropped = normalized.rows.length - rows.length;
      const page = publishedPage({
        dataset,
        normalized,
        plan,
        later,
        saved,
        dropped,
        callId: call.id,
        at,
      });
      const { finished } = page;
      await trx
        .updateTable('search_intelligence_datasets')
        .set(page.update)
        .where('id', '=', dataset.id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
      if (finished && KEYWORD_EVIDENCE_KINDS.has(dataset.dataset_kind))
        await this.announce(trx, dataset.id);
      await trx
        .updateTable('search_intelligence_runs')
        .set({
          ...update,
          completed_calls: run.completed_calls + 1,
          received_rows: run.received_rows + normalized.rows.length,
        })
        .where('id', '=', run.id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
      if (stopped) await this.closeCollecting(trx, at);
      return stopped;
    });
  }
  fail(
    prepared: Extract<PreparedResearch, { action: 'dispatch' | 'publish' }>,
    error: ProviderError,
    at = new Date(),
  ) {
    return this.db.transaction().execute(async (trx) => {
      const run = await this.run(trx).forUpdate().executeTakeFirst();
      if (run?.status !== 'running' || !(await this.owned(trx))) return { stop: true, wait: null };
      const call = await this.calls(trx)
        .where('id', '=', prepared.call.id)
        .where('status', '=', 'dispatched')
        .forUpdate()
        .executeTakeFirst();
      if (!call) return { stop: true, wait: null };
      const { uncertain, retry, refused, attempt, callStatus } = failureStates(
        error,
        prepared.ordinal,
      );
      await this.outcome(trx, call, prepared.ordinal, call.dispatched_at!, attempt, error, at);
      await trx
        .updateTable('search_intelligence_calls')
        .set({
          status: callStatus,
          dispatched_at: retry ? null : call.dispatched_at,
          completed_at: retry ? null : at,
          error_code: error.code,
          error_detail: error.message,
        })
        .where('id', '=', call.id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
      if (!retry) {
        await this.recordFailedCost(trx, { run, call, error }, at);
        await trx
          .updateTable('search_intelligence_datasets')
          .set({ status: 'failed', coverage: 'unknown', collection_ended_at: at })
          .where('id', '=', call.dataset_id)
          .where('workspace_id', '=', run.workspace_id)
          .execute();
      }
      if (uncertain)
        await trx
          .updateTable('search_intelligence_runs')
          .set(uncertainRun(run, at))
          .where('id', '=', run.id)
          .where('workspace_id', '=', run.workspace_id)
          .execute();
      if (uncertain) await this.closeCollecting(trx, at);
      else if (refused) await this.stopRun(trx, run, error.code, at);
      return { stop: uncertain || refused, wait: retry ? retryAt(error, at) : null };
    });
  }
  private async recordFailedCost(
    trx: Database,
    failed: { run: Run; call: Call; error: ProviderError },
    at: Date,
  ) {
    const { run, call } = failed;
    const cost = failedCost(run, failed.error);
    if (!cost) return;
    await trx
      .updateTable('search_intelligence_calls')
      .set({ provider_reported_cost_usd: cost.call })
      .where('id', '=', call.id)
      .where('workspace_id', '=', run.workspace_id)
      .execute();
    await trx
      .updateTable('search_intelligence_runs')
      .set({ provider_reported_cost_usd: cost.run, updated_at: at })
      .where('id', '=', run.id)
      .where('workspace_id', '=', run.workspace_id)
      .execute();
  }
  finish(at = new Date()) {
    return this.db.transaction().execute(async (trx) => {
      const run = await this.run(trx).forUpdate().executeTakeFirst();
      if (run?.status !== 'running' || !(await this.owned(trx))) return;
      await this.closeCollecting(trx, at);
      const datasets = await runDatasets(trx, run);
      const failed = datasets.some(
        (item) => item.status === 'failed' || item.coverage === 'unknown',
      );
      await trx
        .updateTable('search_intelligence_runs')
        .set({ status: failed ? 'partial' : 'succeeded', completed_at: at, updated_at: at })
        .where('id', '=', run.id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
    });
  }
  private async upsertDataset(
    trx: Database,
    run: Run,
    plan: ResearchPlan,
    kind: ReturnType<typeof datasetKind>,
    at: Date,
  ) {
    let dataset = await scopedDataset(trx, run, String(plan.scope_hash));
    if (!dataset)
      dataset = await trx
        .insertInto('search_intelligence_datasets')
        .values(newDataset(run, plan, kind, at))
        .returningAll()
        .executeTakeFirstOrThrow();
    return dataset;
  }
  private async failScopeViolation(
    trx: Database,
    o: {
      run: Run;
      call: Call;
      dataset: Dataset;
      update: ReturnType<typeof costUpdate>['update'];
      missingCost: boolean;
    },
    at: Date,
  ) {
    const { run, call, dataset, update, missingCost } = o;
    await trx
      .updateTable('search_intelligence_calls')
      .set({
        status: 'failed',
        error_code: 'provider_scope_violation',
        error_detail: 'Provider results escaped the reviewed scope',
      })
      .where('id', '=', call.id)
      .where('workspace_id', '=', run.workspace_id)
      .execute();
    await trx
      .updateTable('search_intelligence_datasets')
      .set({ status: 'failed', coverage: 'unknown', collection_ended_at: at })
      .where('id', '=', dataset.id)
      .where('workspace_id', '=', run.workspace_id)
      .execute();
    await trx
      .updateTable('search_intelligence_runs')
      .set({
        ...update,
        status: missingCost ? 'uncertain' : 'partial',
        error_code: 'provider_scope_violation',
        completed_at: at,
      })
      .where('id', '=', run.id)
      .where('workspace_id', '=', run.workspace_id)
      .execute();
    await this.closeCollecting(trx, at);
  }
  private async announce(trx: Database, datasetId: string) {
    await announceEvidence(
      trx,
      { workspaceId: this.task.workspace_id, projectId: this.projectId },
      { kind: 'search_intelligence_dataset', id: datasetId },
    );
  }
  async settle(
    plan: ResearchPlan,
    callId: string,
    later: ResearchPlan[],
    at = new Date(),
    terminalTask = false,
  ) {
    try {
      return await this.publish(plan, callId, later, at, terminalTask);
    } catch (cause) {
      if (!isDataError(cause)) throw cause;
      return this.reject(callId, at, terminalTask);
    }
  }
  reject(callId: string, at = new Date(), terminalTask = false) {
    return this.db.transaction().execute(async (trx) => {
      const run = await this.run(trx).forUpdate().executeTakeFirst();
      if (
        !run ||
        !['running', 'queued'].includes(run.status) ||
        !(terminalTask ? await this.terminalTask(trx) : await this.owned(trx))
      )
        return true;
      const call = await this.calls(trx)
        .where('id', '=', callId)
        .where('status', '=', 'dispatched')
        .forUpdate()
        .executeTakeFirst();
      if (!call) return true;
      await trx
        .updateTable('search_intelligence_calls')
        .set({
          status: 'failed',
          completed_at: at,
          error_code: 'normalization_failed',
          error_detail: 'The provider response could not be saved',
        })
        .where('id', '=', call.id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
      await trx
        .updateTable('search_intelligence_datasets')
        .set({ status: 'failed', coverage: 'unknown', collection_ended_at: at })
        .where('id', '=', call.dataset_id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
      const { missingCost, update } = rejectedCost(run, call, at);
      await trx
        .updateTable('search_intelligence_runs')
        .set(update)
        .where('id', '=', run.id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
      if (missingCost) await this.closeCollecting(trx, at);
      return missingCost;
    });
  }
  refuse(
    prepared: Extract<PreparedResearch, { action: 'dispatch' | 'publish' }>,
    error: ProviderError,
    at = new Date(),
  ) {
    return this.db.transaction().execute(async (trx) => {
      const run = await this.run(trx).forUpdate().executeTakeFirst();
      if (run?.status !== 'running' || !(await this.owned(trx))) return;
      await trx
        .updateTable('search_intelligence_calls')
        .set({ status: 'failed', completed_at: at, error_code: error.code, error_detail: '' })
        .where('id', '=', prepared.call.id)
        .where('workspace_id', '=', run.workspace_id)
        .where('status', '=', 'intent')
        .execute();
      await this.stopRun(trx, run, error.code, at);
    });
  }
  private async stopRun(trx: Database, run: Run, code: string, at: Date) {
    await trx
      .updateTable('search_intelligence_runs')
      .set(stoppedRun(run, code, at))
      .where('id', '=', run.id)
      .where('workspace_id', '=', run.workspace_id)
      .execute();
    await this.closeCollecting(trx, at);
  }
  closeCollecting(db: Database, at: Date) {
    const { workspace_id: workspaceId, project_id: projectId } = this.task;
    return closeCollecting(db, { workspaceId, projectId, runId: this.runId }, at);
  }
}

export function closeCollecting(
  db: Database,
  run: { workspaceId: string; projectId: string | null; runId: string },
  at: Date,
) {
  return db
    .updateTable('search_intelligence_datasets')
    .set({ status: 'failed', coverage: 'unknown', collection_ended_at: at })
    .where('workspace_id', '=', run.workspaceId)
    .where('project_id', '=', run.projectId)
    .where('run_id', '=', run.runId)
    .where('status', '=', 'collecting')
    .execute();
}
