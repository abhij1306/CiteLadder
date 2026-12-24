import { afterAll, expect, it } from 'vitest';

import { policy } from '../src/config.ts';
import { route, visibilityReads } from './visibility-read-support.ts';

const { db, fixtures, get, measuredRun } = visibilityReads();

afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const metrics = {
  total_completed: 4,
  brand_mention_count: 3,
  brand_mention_rate: 0.75,
  coverage: { requested: 4, failed: 0, not_run: 0 },
};

it('refuses a period with too many runs, and only drops the comparison for an earlier one', async () => {
  const tenant = await fixtures.tenant();
  const runs = async (...days: string[]) => {
    const ids: string[] = [];
    for (const day of days) ids.push(await measuredRun(tenant, `${day}T00:00:00Z`, metrics));
    return ids;
  };
  const chosen = await runs('2026-04-02', '2026-04-05');
  const period = () =>
    get(tenant, route(tenant), {
      selection_mode: 'range',
      from: '2026-04-01T00:00:00Z',
      to: '2026-04-08T00:00:00Z',
    });
  const bound = policy.visibility.range_max_runs;
  try {
    policy.visibility.range_max_runs = 1;
    const refused = await period();
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain('Select a narrower period');

    policy.visibility.range_max_runs = 2;
    await runs('2026-03-26', '2026-03-27');
    expect((await period()).body.comparison).toMatchObject({ status: 'comparable' });
    await runs('2026-03-28');
    const shown = await period();
    expect(shown.status).toBe(200);
    expect(shown.body).toMatchObject({
      source_audit_ids: chosen,
      visibility_rate: 0.75,
      comparison: { status: 'too_many_runs', baseline_audit_ids: [], deltas: {} },
    });
  } finally {
    policy.visibility.range_max_runs = bound;
  }
});
