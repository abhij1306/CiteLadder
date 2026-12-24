import { randomUUID } from 'node:crypto';
import { record } from '../../db/json.ts';
import { failureFacts, getLogger } from '../../logging.ts';
import { answerRequestSchema, type Answer } from '../../answer-engines/contracts.ts';
import { UnusableAnswer } from '../../answer-engines/unusable-answer.ts';
import { providerRetries } from '../../config/provider-retries.ts';
import { isTransientDatabaseError } from '../../db/errors.ts';
import { ProviderError } from '../../providers/errors.ts';
import { withRetries } from '../../providers/retry.ts';
import { searchPolicy } from '../../search-surfaces/dataforseo.ts';
import { auditPolicy } from '../config.ts';
import type { ExecutionContext } from '../execution-context.ts';
import { persistAnswerFailure, persistExecutionSuccess } from '../result-persistence.ts';
import type { PhaseDeps, SurfaceAdapter, TaskFailure } from './adapter.ts';
import { pauseRefused } from './refusals.ts';

export function directRequest(context: ExecutionContext) {
  const { task, audit, config, measurement } = context;
  const parsed = answerRequestSchema.safeParse({
    logical_engine: task.logical_engine,
    transport_provider: task.transport_provider,
    transport_model: task.transport_model,
    prompt: task.prompt_text,
    system_instruction: audit.system_instruction,
    timeout_seconds: measurement.timeout_seconds,
    max_output_tokens: measurement.max_output_tokens,
    retrieval_enabled: measurement.retrieval_enabled,
    reasoning_effort: record(context.route).reasoning_effort ?? '',
    anthropic_thinking: context.route.anthropic_thinking ?? null,
    country_code: config.country_code,
    anthropic_max_uses: config.anthropic_max_uses,
    openai_max_tool_calls: config.openai_max_tool_calls,
  });
  if (!parsed.success) throw new ProviderError('parse_error');
  return parsed.data;
}

export function failureFor(failure: TaskFailure): {
  error: ProviderError;
  called: boolean;
} {
  switch (failure.kind) {
    case 'context_unavailable':
      return { error: failure.error, called: false };
    case 'run_deadline':
    case 'recovery_deadline':
      return {
        error: new ProviderError(auditPolicy.constants.error_run_deadline),
        called: false,
      };
    case 'internal':
      return {
        error:
          failure.error instanceof ProviderError ? failure.error : new ProviderError('unknown'),
        called: failure.dispatched,
      };
    default: {
      const exhaustive: never = failure;
      return exhaustive;
    }
  }
}

async function saveAnswer(deps: PhaseDeps, context: ExecutionContext, answer: Answer) {
  const { task } = context;
  const callId = randomUUID();
  let derive: Awaited<ReturnType<PhaseDeps['derivation']>> | undefined;
  try {
    await withRetries(
      async () => {
        derive ??= await deps.derivation(context, answer);
        return persistExecutionSuccess(deps.db, task, deps.owner, answer, derive, {
          at: deps.now(),
          callId,
        });
      },
      {
        policy: providerRetries.answer_save,
        advise: (error) => (isTransientDatabaseError(error) ? {} : null),
      },
    );
  } catch (error) {
    getLogger('workers.audit').warning('audit_answer_unsaved', {
      task_id: task.id,
      engine: task.logical_engine,
      ...failureFacts(error),
    });
    throw new UnusableAnswer(answer, {
      code: searchPolicy.constants.error_result_unsaved,
      retryable: false,
      callId,
    });
  }
}

export const llmSurface: SurfaceAdapter = {
  capacity: (_task, context) => context.capacity,
  recoveryDeadline: () => null,
  async dispatch(deps: PhaseDeps, { context, state, signal }) {
    const claimed = context.task;
    const request = directRequest(context);
    state.started = true;
    let answer;
    try {
      answer = await deps.executeAnswer(
        request,
        { secret: context.secret, base_url: context.endpoint },
        deps.runtime.providers,
        deps.send,
        signal,
      );
    } catch (error) {
      const safe = error instanceof ProviderError ? error : new ProviderError('unknown');
      getLogger('workers.audit').warning('audit_answer_failed', {
        task_id: claimed.id,
        engine: claimed.logical_engine,
        ...failureFacts(error),
        persisted_code: safe.code,
      });
      state.rateError = safe;
      await pauseRefused(deps, safe, context);
      await persistAnswerFailure(deps.db, claimed, deps.owner, safe, deps.runtime, {
        called: true,
        at: deps.now(),
      });
      return;
    }
    await saveAnswer(deps, context, answer);
  },
  fail(deps, { task, failure }) {
    const { error, called } = failureFor(failure);
    return persistAnswerFailure(deps.db, task, deps.owner, error, deps.runtime, {
      called,
      at: deps.now(),
    });
  },
};
