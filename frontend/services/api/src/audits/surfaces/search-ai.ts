import {
  overviewAnswer,
  parseOverview,
  surfaceFailure,
  type OverviewResult,
} from '../../search-surfaces/parsing.ts';
import {
  isOverviewObservation,
  persistOverviewFailure,
  persistOverviewObservation,
} from '../surface-persistence.ts';
import { serpEngine } from '../../search-surfaces/dataforseo.ts';
import { observedAdapter, type ObservedSurface } from './dataforseo.ts';

const searchAiSurface: ObservedSurface = {
  capacity: (_task, context) => context.capacity,
  recoveryDeadline: () => null,
  pollCeiling: true,
  requestSettings: (frozen) => frozen.request_settings ?? {},
  async settle(deps, context, payload, taskId) {
    const engine = serpEngine(context.task.logical_engine);
    const result = parseOverview(engine, payload, taskId);
    if (result === 'still_pending') return 'still_pending';
    if (isOverviewObservation(result))
      await persistOverviewObservation(
        deps.db,
        context.task,
        deps.owner,
        result,
        await deps.derivation(context, overviewAnswer(engine, result)),
        deps.now(),
      );
    else
      await persistOverviewFailure(deps.db, context.task, deps.owner, result, deps.runtime, {
        exchange: 'unpaid',
        at: deps.now(),
      });
    return 'settled';
  },
  failTask(deps, task, _context, { code, exchange, error }) {
    const result: OverviewResult =
      code === 'provider_error'
        ? {
            ...surfaceFailure('submission_unreconciled'),
            outcome: 'provider_error',
            error_code: error?.code ?? code,
          }
        : surfaceFailure(code);
    return persistOverviewFailure(deps.db, task, deps.owner, result, deps.runtime, {
      exchange,
      at: deps.now(),
    });
  },
};

export const searchAiAdapter = observedAdapter(searchAiSurface);
