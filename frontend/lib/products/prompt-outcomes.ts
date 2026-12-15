import type { CommerceProductDetail } from '@citeladder/contracts/commerce-suite';

export type ProductRun = CommerceProductDetail['answers'][number];

export type EngineOutcome = Readonly<{
  engine: string;
  named: number;
  won: number;
  lost: number;
  winRate: number | null;
  position: number | null;
}>;

function engineOutcome(engine: string, runs: readonly ProductRun[]): EngineOutcome {
  const won = runs.filter((run) => run.outcome === 'won').length;
  const lost = runs.filter((run) => run.outcome === 'lost').length;
  const ranks = runs.flatMap((run) => (run.rank === null ? [] : [run.rank]));
  return {
    engine,
    named: runs.length,
    won,
    lost,
    winRate: won + lost ? won / (won + lost) : null,
    position: ranks.length ? ranks.reduce((sum, rank) => sum + rank, 0) / ranks.length : null,
  };
}

export function engineOutcomes(runs: readonly ProductRun[]): EngineOutcome[] {
  const byEngine = new Map<string, ProductRun[]>();
  for (const run of runs) {
    const list = byEngine.get(run.engine);
    if (list) list.push(run);
    else byEngine.set(run.engine, [run]);
  }
  return [...byEngine]
    .map(([engine, engineRuns]) => engineOutcome(engine, engineRuns))
    .sort((a, b) => b.named - a.named || a.engine.localeCompare(b.engine));
}
