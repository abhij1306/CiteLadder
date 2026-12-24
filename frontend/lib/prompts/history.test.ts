import { expect, it } from 'vite-plus/test';

import type { PromptHistory } from '@citeladder/contracts';
import { enginesAsked, mentionRatePoints } from './history';

const run = (completed_at: string, engines?: string[]) =>
  ({ completed_at, engines }) as PromptHistory['points'][number];

it('names every engine asked in the answer window, unknown when a run there did not say', () => {
  const points = [
    run('2026-01-05T00:00:00Z', ['perplexity']),
    run('2026-03-02T00:00:00Z', ['gemini', 'chatgpt']),
    run('2026-03-09T00:00:00Z', ['claude', 'chatgpt']),
  ];
  expect(enginesAsked(points, '2026-02-01T00:00:00Z')).toEqual(['gemini', 'chatgpt', 'claude']);
  expect(enginesAsked(points, '2026-04-01T00:00:00Z')).toEqual([]);
  expect(enginesAsked([...points, run('2026-03-16T00:00:00Z')], undefined)).toBeNull();
});

it('says a run without answers had none, as the run-data table does', () => {
  const [point] = mentionRatePoints(
    [{ ...run('2026-03-02T00:00:00Z'), mention_rate: null }],
    'UTC',
  );
  expect(point).toMatchObject({ label: 'Mar 2, 2026 · No answers', value: null });
});
