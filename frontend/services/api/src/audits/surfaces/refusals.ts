import type { ProviderError } from '../../providers/errors.ts';
import { getLogger } from '../../logging.ts';
import { ownedAuditTask } from '../../queue/audit-queue.ts';
import { searchPolicy } from '../../search-surfaces/dataforseo.ts';
import {
  pauseExecutionCredential,
  pauseUnavailableAccount,
  type ExecutionContext,
} from '../execution-context.ts';
import type { PhaseDeps } from './adapter.ts';

const REFUSAL_PAUSES = new Map([
  ['auth_failure', pauseExecutionCredential],
  [searchPolicy.constants.error_account_unavailable, pauseUnavailableAccount],
]);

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
  const paused = await deps.db.transaction().execute(async (trx) => {
    if (!(await ownedAuditTask(trx, context.task, deps.owner))) return false;
    await pause(trx, context, deps.runtime, deps.now());
    return true;
  });
  if (paused) getLogger('workers.audit').info('provider_connection_paused', facts);
}
