import { describe, expect, it } from 'vitest';

import { mentionSov } from '../src/visibility/metrics.ts';
import { samePeriod, type TrendSource } from '../src/visibility/runs.ts';
import type { RunSelection } from '../src/visibility/selection.ts';
import { bucketStart, foldBucket } from '../src/visibility/trend-folding.ts';

function source(metrics: Record<string, unknown>, completed: number): TrendSource {
  return {
    snapshotId: crypto.randomUUID(),
    auditId: crypto.randomUUID(),
    createdAt: '2026-03-02T08:45:00.000000',
    completedAt: '2026-03-02T09:00:00.000000',
    logicalEngine: null,
    transportModel: 'model-a',
    retrievalEnabled: true,
    modelProvenance: [],
    panelHash: null,
    wholeSet: true,
    analyzerVersion: 'v1',
    scoringRuleVersion: 'v1',
    totalCompleted: completed,
    visibilityScore: null,
    metrics: { total_completed: completed, ...metrics },
    comparisonKey: 'key',
    promptPerformanceScore: null,
  };
}

describe('samePeriod', () => {
  const selection = (auditId: string | null, auditIds: string[]): RunSelection => ({
    workspaceId: 'w',
    projectId: 'p',
    marketId: null,
    auditId,
    auditIds,
    logicalEngine: null,
    cohort: 'core',
    fromAt: null,
    toAt: null,
  });

  it('matches the runs the selection loads, so a single-run pick inside a pool is not the period', () => {
    const period = selection(null, ['b', 'a']);
    expect(
      [selection(null, ['a', 'b']), selection('a', ['a', 'b']), selection(null, ['a'])].map(
        (picked) => samePeriod({ period, selection: picked }),
      ),
    ).toEqual([true, false, false]);
  });
});

describe('bucketStart', () => {
  it('starts weeks on the ISO Monday, across a month and a year', () => {
    expect(bucketStart('2026-03-01T23:59:59.999999', 'week')).toBe('2026-02-23T00:00:00.000000');
    expect(bucketStart('2026-03-02T00:00:00.000000', 'week')).toBe('2026-03-02T00:00:00.000000');
    expect(bucketStart('2027-01-01T12:00:00.000000', 'week')).toBe('2026-12-28T00:00:00.000000');
    expect(bucketStart('2026-03-31T12:00:00.000000', 'month')).toBe('2026-03-01T00:00:00.000000');
  });
});

describe('mentionSov', () => {
  it('sums every brand key a bucket saw, so a rename does not undercount', () => {
    const counts = { Acme: 3, 'Acme Corp': 2, Rival: 5 };
    expect(mentionSov(counts, new Set(['Acme', 'Acme Corp']))).toBe(0.5);
    expect(mentionSov({ Acme: 0 }, new Set(['Acme']))).toBeNull();
  });
});

describe('foldBucket', () => {
  it('weights rates by responses and never dilutes one a run did not record', () => {
    const recorded = source({ owned_citation_rate: 0.5, brand_mention_rate: 1 }, 4);
    const unrecorded = source({ brand_mention_rate: 0 }, 4);

    const point = foldBucket('2026-03-02T00:00:00.000000', [recorded, unrecorded]);
    expect(point.created_at).toBeNull();

    expect(point.visibility_rate).toBe(0.5);
    expect(point.owned_citation_rate).toBe(0.5);
    expect(point.completed_at).toBe('2026-03-02T00:00:00Z');
  });
});
