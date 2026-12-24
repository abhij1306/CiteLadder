import { afterAll, expect, it } from 'vitest';

import { setLogSink } from '../src/logging.ts';
import { InputsChangedError } from '../src/queue/executor.ts';
import { logLaneFailure } from '../src/queue/lane-log.ts';

const lines: unknown[] = [];
const restore = setLogSink((line) => lines.push(JSON.parse(line)));
afterAll(() => {
  setLogSink(restore);
});

it('warns of inputs that changed during the work only when no attempt is left', () => {
  const task = { id: 'task', workspace_id: 'workspace', attempt_count: 1 };
  const failed = (outcome: 'retry' | 'failed', error: Error) =>
    logLaneFailure('analytics_tasks', task, { phase: 'snapshot', startedAt: 0, outcome, error });
  failed('retry', new InputsChangedError('An import landed'));
  failed('failed', new InputsChangedError('An import landed'));
  failed('retry', new Error('Something else'));
  expect(lines).toEqual([
    expect.objectContaining({ level: 'info', outcome: 'retry', error_code: 'inputs_changed' }),
    expect.objectContaining({ level: 'warning', outcome: 'failed', error_code: 'inputs_changed' }),
    expect.objectContaining({ level: 'warning', outcome: 'retry', error_code: null }),
  ]);
});
