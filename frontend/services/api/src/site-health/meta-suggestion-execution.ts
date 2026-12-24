import type { ServiceConfig } from '../config.ts';
import { loadWorkerSettings } from '../config/analytics.ts';
import { interactiveExecution } from '../config/execution.ts';
import type { Database } from '../db/database.ts';
import { interactiveSlots } from '../http/interactive-slots.ts';
import { getLogger } from '../logging.ts';
import type { ModelGateway } from '../models/gateway.ts';
import { configuredGateway } from '../perception/model-call.ts';
import { AnalyticsWorker } from '../workers/analytics-worker.ts';
import { metaSuggestionTask } from './meta-suggestion-task.ts';
import { requestMetaSuggestions } from './meta-suggestions.ts';

const logger = getLogger('app.site_health.meta_suggestions');

export async function generateMetaSuggestions(
  db: Database,
  input: Parameters<typeof requestMetaSuggestions>[1] &
    Readonly<{
      userId: string;
      config: ServiceConfig;
      signal: AbortSignal;
      gateway?: () => ModelGateway | null;
    }>,
) {
  const { response, taskId } = await requestMetaSuggestions(db, input);
  if (taskId !== null) await runInline(db, { ...input, taskId });
  return response;
}

async function runInline(
  db: Database,
  input: Parameters<typeof generateMetaSuggestions>[1] & Readonly<{ taskId: string }>,
) {
  const { taskId } = input;
  const gateway = input.gateway ?? configuredGateway;
  if (gateway() === null) return;
  const slot = interactiveSlots.tryAcquire({
    workspaceId: input.workspaceId,
    userId: input.userId,
  });
  if (slot === null) return;
  try {
    const signal = AbortSignal.any([
      slot.signal,
      input.signal,
      AbortSignal.timeout(interactiveExecution.timeoutSeconds * 1000),
    ]);
    const worker = new AnalyticsWorker(db, loadWorkerSettings(input.config.settings), {
      taskScope: { workspaceId: input.workspaceId, taskIds: [taskId] },
      executors: { meta_suggestions: metaSuggestionTask(gateway, signal) },
      signal,
    });
    await worker.runOnce();
  } catch (error) {
    logger.exception('meta_suggestions_inline_failed', error, { task_id: taskId });
  } finally {
    slot.release();
  }
}
