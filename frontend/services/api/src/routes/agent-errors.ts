import { asApiErrorCode } from '@citeladder/contracts/error-codes';
import { AgentError } from '../agent/contracts.ts';
import { isRetryableContention } from '../db/errors.ts';
import { ApiError, notFound } from '../errors.ts';

export async function mapped<T>(action: () => Promise<T>) {
  try {
    return await action();
  } catch (error) {
    if (isRetryableContention(error))
      throw new ApiError(409, 'Agent request conflicts with the current state', {
        code: asApiErrorCode('agent_run_active'),
        retryable: true,
      });
    if (!(error instanceof AgentError)) throw error;
    throw agentHttpError(error.code);
  }
}
function agentHttpError(code: string) {
  if (code === 'model_unavailable')
    return new ApiError(503, 'The Agent model is not configured', {
      code: asApiErrorCode('agent_model_unavailable'),
    });
  if (code === 'model_changed')
    return new ApiError(409, 'The Agent model changed', { code: asApiErrorCode('model_changed') });
  if (code === 'model_locked')
    return new ApiError(
      409,
      'The model is set once the chat has replied. Start a new chat to use another model.',
      {
        code: asApiErrorCode('agent_model_locked'),
      },
    );
  if (code === 'access_revoked' || code === 'capability_unavailable')
    return new ApiError(403, 'Agent run permission is unavailable');
  if (code === 'agent_context_unavailable') return notFound('Agent context');
  if (code === 'agent_workflow_unavailable') return notFound('Agent workflow');
  if (code === 'agent_page_unavailable')
    return new ApiError(422, 'Choose one of the content pages in your latest crawl', {
      code: asApiErrorCode('validation_error'),
    });
  const suggestion = SUGGESTION_CONFLICTS[code];
  if (suggestion)
    return new ApiError(409, suggestion, { code: asApiErrorCode('agent_suggestion_conflict') });
  return new ApiError(409, 'Agent request conflicts with the current state', {
    code: asApiErrorCode(conflictCode(code)),
  });
}
const SUGGESTION_CONFLICTS: Readonly<Record<string, string>> = {
  suggestion_not_open: 'This suggestion is no longer open.',
  suggestion_not_ready:
    'This suggestion has no text to apply: it needs a fact from you or is advice only.',
  suggestion_not_revertible: 'Only an applied or dismissed suggestion can be reverted.',
  suggestion_revert_refused:
    'The text this suggestion changed was edited after it was applied, so reverting it would undo that edit.',
  suggestion_too_long: 'Applying it would make the page longer than a document can be.',
};
function conflictCode(code: string) {
  if (code === 'output_conflict') return 'agent_output_conflict';
  if (code === 'agent_skill_unknown') return 'validation_error';
  return code;
}
