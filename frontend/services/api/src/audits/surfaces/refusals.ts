import { logicalEngineSchema } from '@citeladder/contracts/providers';
import { getLogger } from '../../logging.ts';
import { ProviderError } from '../../providers/errors.ts';
import { credentialRefused } from '../../providers/probes.ts';
import { ownedAuditTask } from '../../queue/audit-queue.ts';
import { searchPolicy } from '../../search-surfaces/dataforseo.ts';
import {
  pauseExecutionCredential,
  pauseUnavailableAccount,
  type ExecutionContext,
} from '../execution-context.ts';
import type { PhaseDeps } from './adapter.ts';

const AUTH_FAILURE = 'auth_failure';
const REFUSAL_PAUSES = new Map([
  [AUTH_FAILURE, pauseExecutionCredential],
  [searchPolicy.constants.error_account_unavailable, pauseUnavailableAccount],
]);

const accountStatusIsNumeric = (context: ExecutionContext) =>
  context.task.transport_provider === 'dataforseo';

function refusedForEveryPrompt(deps: PhaseDeps, context: ExecutionContext) {
  return credentialRefused({
    baseUrl: context.route.base_url,
    engine: logicalEngineSchema.parse(context.task.logical_engine),
    transport: context.task.transport_provider,
    model: context.task.transport_model,
    secret: context.secret,
    settings: deps.runtime.providers,
    send: deps.send,
  });
}

export async function pauseRefused(
  deps: PhaseDeps,
  error: ProviderError,
  context: ExecutionContext,
) {
  const pause = REFUSAL_PAUSES.get(error.code);
  if (!pause) return;
  const facts = {
    task_id: context.task.id,
    connection_id: context.connectionId,
    error_code: error.code,
  };
  const shared = context.route.credential_source === 'platform';
  const promptCanCause = error.code === AUTH_FAILURE || !accountStatusIsNumeric(context);
  if (shared && promptCanCause && !(await refusedForEveryPrompt(deps, context))) {
    getLogger('workers.audit').info('provider_refusal_not_credential', facts);
    return;
  }
  const paused = await deps.db.transaction().execute(async (trx) => {
    if (!(await ownedAuditTask(trx, context.task, deps.owner))) return false;
    await pause(trx, context, deps.runtime, deps.now());
    return true;
  });
  if (paused) getLogger('workers.audit').info('provider_connection_paused', facts);
}
