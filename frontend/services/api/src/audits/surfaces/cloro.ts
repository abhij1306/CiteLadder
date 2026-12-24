import { cloroTask, parseCloro } from '../../answer-engines/cloro.ts';
import {
  createCloroClient,
  failedTaskError,
  type CloroTaskState,
} from '../../answer-engines/cloro-tasks.ts';
import { finished } from '../../answer-engines/execute.ts';
import { providerPolicy } from '../../providers/config.ts';
import { ProviderError } from '../../providers/errors.ts';
import type { AuditTask } from '../../queue/audit-queue.ts';
import type { ExecutionContext } from '../execution-context.ts';
import { persistExecutionSuccess, persistSurfaceFailure } from '../result-persistence.ts';
import { commitSubmissionIntent } from '../submission-intent.ts';
import { persistSurfaceExchange, releaseRefusedSubmission } from '../surface-persistence.ts';
import type { DispatchState, PhaseDeps, SurfaceAdapter } from './adapter.ts';
import { directRequest, failureFor, llmSurface } from './llm.ts';
import { pauseRefused } from './refusals.ts';

const cloro = providerPolicy.cloro;
type Client = ReturnType<typeof createCloroClient>;
type Exchange = 'none' | 'unpaid';

const asProviderError = (error: unknown, fallback: string) =>
  error instanceof ProviderError ? error : new ProviderError(fallback);

async function failTask(
  deps: PhaseDeps,
  context: ExecutionContext,
  failure: { task: AuditTask; error: ProviderError; exchange: Exchange },
) {
  await pauseRefused(deps, failure.error, context);
  await persistSurfaceFailure(deps.db, failure.task, deps.owner, failure.error, deps.runtime, {
    exchange: failure.exchange,
    record: { kind: 'failure_artifact', outcome: failure.error.code },
    at: deps.now(),
  });
}

async function submit(
  deps: PhaseDeps,
  { context, state }: { context: ExecutionContext; state: DispatchState },
  client: Client,
) {
  state.handed = false;
  const intent = await commitSubmissionIntent(deps.db, context, deps.owner, deps.now());
  state.handed = true;
  if (!intent) return;
  const task = intent.task;
  let taskId: string;
  try {
    taskId = await client.submit(cloroTask(directRequest(context), task.provider_submission_ref));
  } catch (error) {
    const safe = asProviderError(error, 'client_error');
    if (safe.code === 'rate_limit') {
      await releaseRefusedSubmission(deps.db, task, deps.owner, safe, deps.runtime, deps.now());
      throw safe;
    }
    if (safe.retryable)
      await persistSurfaceExchange(deps.db, {
        claimed: task,
        owner: deps.owner,
        exchange: {
          kind: 'submission_uncertain',
          error: safe,
          chargeMicrousd: null,
          delaySeconds: cloro.poll_interval_seconds,
        },
        at: deps.now(),
      });
    else await failTask(deps, context, { task, error: safe, exchange: 'none' });
    return;
  }
  const delaySeconds = cloro.first_poll_delay_seconds;
  await persistSurfaceExchange(deps.db, {
    claimed: task,
    owner: deps.owner,
    exchange: intent.fresh
      ? { kind: 'submitted', taskId, chargeMicrousd: null, raw: { task_id: taskId }, delaySeconds }
      : {
          kind: 'reconciled',
          reconciliation: { task_id: taskId },
          taskId,
          chargeMicrousd: null,
          delaySeconds,
        },
    at: deps.now(),
  });
}

async function settle(deps: PhaseDeps, context: ExecutionContext, state: CloroTaskState) {
  const task = context.task;
  if (state.task.status === 'FAILED') {
    await failTask(deps, context, {
      task,
      error: failedTaskError(state.response),
      exchange: 'unpaid',
    });
    return;
  }
  let answer;
  try {
    answer = finished(
      parseCloro(state.response, directRequest(context), {
        taskId: state.task.id,
        latencyMs: state.task.latencyMs ?? null,
        creditsCharged: state.credits?.creditsCharged ?? null,
      }),
      state.response,
      deps.runtime.providers,
    );
  } catch (error) {
    await failTask(deps, context, {
      task,
      error: asProviderError(error, 'parse_error'),
      exchange: 'unpaid',
    });
    return;
  }
  await persistExecutionSuccess(
    deps.db,
    task,
    deps.owner,
    answer,
    await deps.derivation(context, answer),
    { surface: true, at: deps.now() },
  );
}

async function poll(deps: PhaseDeps, context: ExecutionContext, client: Client) {
  let state: CloroTaskState;
  try {
    state = await client.retrieve(context.task.provider_task_id);
  } catch (error) {
    const safe = asProviderError(error, 'parse_error');
    if (!safe.retryable) {
      await failTask(deps, context, { task: context.task, error: safe, exchange: 'unpaid' });
      return;
    }
    await persistSurfaceExchange(deps.db, {
      claimed: context.task,
      owner: deps.owner,
      exchange: { kind: 'poll_failed', error: safe, delaySeconds: cloro.poll_interval_seconds },
      at: deps.now(),
    });
    if (safe.code === 'rate_limit') throw safe;
    return;
  }
  if (state.task.status === 'QUEUED' || state.task.status === 'PROCESSING')
    await persistSurfaceExchange(deps.db, {
      claimed: context.task,
      owner: deps.owner,
      exchange: { kind: 'still_pending', delaySeconds: cloro.poll_interval_seconds },
      at: deps.now(),
    });
  else await settle(deps, context, state);
}

export const cloroAdapter: SurfaceAdapter = {
  capacity: (_task, context) => context.capacity,
  recoveryDeadline: (task) =>
    task.provider_task_submitted_at
      ? new Date(task.provider_task_submitted_at.getTime() + cloro.recovery_hours * 3600000)
      : null,
  async dispatch(deps, { context, state, signal }) {
    state.started = true;
    const client = createCloroClient(
      { secret: context.secret, base_url: context.endpoint },
      deps.runtime.providers,
      { send: deps.send, signal },
    );
    if (context.task.provider_task_id) await poll(deps, context, client);
    else await submit(deps, { context, state }, client);
  },
  async fail(deps, failed) {
    const { task, failure } = failed;
    const stored = await deps.db
      .selectFrom('audit_tasks')
      .select('provider_submission_ref')
      .where('id', '=', task.id)
      .where('workspace_id', '=', task.workspace_id)
      .executeTakeFirst();
    if (!stored?.provider_submission_ref) return llmSurface.fail(deps, failed);
    if (failure.kind === 'internal') return;
    const { error } = failureFor(failure);
    return persistSurfaceFailure(deps.db, task, deps.owner, error, deps.runtime, {
      exchange: 'none',
      record: { kind: 'failure_artifact', outcome: error.code },
      at: deps.now(),
    });
  },
};
