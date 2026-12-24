import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { addDays, utcDay } from '../src/calendar-days.ts';
import { ReferralClassifications } from '../src/referrals/persisted.ts';
import { buildTrafficProjection } from '../src/traffic/projection.ts';
import { Fixtures, testDatabase } from './support.ts';
import { requests, tenant, type Tenant } from './traffic-fixtures.ts';

const db = testDatabase(),
  fixtures = new Fixtures(db);
let t: Tenant, request: ReturnType<typeof requests>;
beforeEach(async () => {
  t = await tenant(db, fixtures);
  request = requests(db, t);
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

describe('custom Performance ranges', () => {
  it('ends a custom range at the newest calendar day before any import, and refuses a future start', async () => {
    const today = utcDay(new Date());
    const admitted = await request(
      `performance/range?from=${addDays(today, -9)}&to=${addDays(today, 30)}`,
      { method: 'POST' },
    );
    expect([admitted.body.window_start, admitted.body.window_end]).toEqual([
      addDays(today, -9),
      addDays(today, 1),
    ]);
    for (const [from, to] of [
      [addDays(today, 2), addDays(today, 30)],
      ['9999-12-01', '9999-12-31'],
    ])
      expect(
        (await request(`performance/range?from=${from}&to=${to}`, { method: 'POST' })).response
          .status,
      ).toBe(422);
    const queued = await db
      .selectFrom('analytics_tasks')
      .select('id')
      .where('project_id', '=', t.projectId)
      .execute();
    expect(queued.map((row) => row.id)).toEqual([admitted.body.task_id]);
  });

  it('refuses day arithmetic past the last four-digit year instead of returning a day that sorts earlier', () => {
    expect(addDays('9999-12-30', 1)).toBe('9999-12-31');
    expect(() => addDays('9999-12-31', 1)).toThrow(RangeError);
    for (const granularity of ['day', 'week', 'month'])
      expect(() =>
        buildTrafficProjection({
          windowStart: '9999-12-01',
          windowEnd: '9999-12-31',
          granularity,
          rows: [],
          referrals: new ReferralClassifications([]),
        }),
      ).toThrow(RangeError);
  });
});
