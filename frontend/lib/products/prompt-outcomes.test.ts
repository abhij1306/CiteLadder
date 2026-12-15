import { describe, expect, it } from 'vite-plus/test';

import { engineOutcomes, type ProductRun } from './prompt-outcomes';

function outcomeOf(rank: number | null): ProductRun['outcome'] {
  if (rank === null) return 'unranked';
  return rank === 1 ? 'won' : 'lost';
}

function run(id: number, engine: string, rank: number | null): ProductRun {
  const task = `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`;
  return {
    task_id: task,
    audit_id: task,
    prompt_id: null,
    prompt_text: 'best road shoes',
    engine,
    completed_at: '2026-11-03T00:00:00Z',
    rank,
    outcome: outcomeOf(rank),
  };
}

describe('engineOutcomes', () => {
  it('tallies each engine’s runs, most named first, over ranked runs only', () => {
    expect(
      engineOutcomes([
        run(1, 'chatgpt', 2),
        run(2, 'claude', 1),
        run(3, 'chatgpt', 1),
        run(4, 'chatgpt', null),
        run(5, 'chatgpt', 3),
      ]),
    ).toEqual([
      { engine: 'chatgpt', named: 4, won: 1, lost: 2, winRate: 1 / 3, position: 2 },
      { engine: 'claude', named: 1, won: 1, lost: 0, winRate: 1, position: 1 },
    ]);
  });

  it('leaves win rate and position unknown for an engine that only named it unranked', () => {
    expect(engineOutcomes([run(1, 'gemini', null)])).toEqual([
      { engine: 'gemini', named: 1, won: 0, lost: 0, winRate: null, position: null },
    ]);
  });
});
