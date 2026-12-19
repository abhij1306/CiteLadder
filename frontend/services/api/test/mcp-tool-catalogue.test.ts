import { afterAll, expect, it } from 'vitest';
import { z } from 'zod';
import { mcpPolicy } from '../src/mcp/config.ts';
import { dispatchTool, tools } from '../src/mcp/tools.ts';
import { callerMessage } from '../src/mcp/types.ts';
import { testDatabase } from './support.ts';
import { VisibilityFixtures, type Tenant } from './visibility-fixtures.ts';

const db = testDatabase();
const fixtures = new VisibilityFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const origin = 'https://app.example.test';
const listedSchema = z.object({
  properties: z.record(z.string(), z.object({ enum: z.array(z.json()).optional() })),
  required: z.array(z.string()).default([]),
});
const beyondProject: Record<string, Record<string, unknown>> = {
  search: { query: 'pricing' },
  fetch: { id: 'citeladder://visibility_result/00000000-0000-4000-8000-000000000000' },
  read_visibility_trends: { from_at: '2026-01-01T00:00:00Z', to_at: '2026-02-01T00:00:00Z' },
  read_search_dataset: { dataset_id: '00000000-0000-4000-8000-000000000000' },
  read_source_url: { url: 'https://example.test/pricing' },
  read_ai_traffic_url: { url: 'https://example.test/pricing' },
};

function calls(tenant: Tenant) {
  return tools.flatMap((tool) => {
    const schema = listedSchema.parse(tool.inputSchema);
    const base = {
      ...('project_id' in schema.properties ? { project_id: tenant.projectId } : {}),
      ...beyondProject[tool.name],
    };
    const views = schema.properties.view?.enum ?? [null];
    return views.map((view) => ({
      name: tool.name,
      label: view ? `${tool.name} ${view}` : tool.name,
      required: schema.required,
      args: view ? { ...base, view } : base,
    }));
  });
}
const caller = (tenant: Tenant) => ({
  kind: 'member' as const,
  userId: tenant.userId,
  workspaceId: tenant.workspaceId,
  projectId: tenant.projectId,
});

it('answers every listed tool and view for a project with no data, or names the argument it needs', async () => {
  const tenant = await fixtures.tenant();
  const planned = calls(tenant);
  expect(planned.filter((call) => call.required.some((key) => !(key in call.args)))).toEqual([]);
  const outcomes = new Map<string, string>();
  for (const call of planned) {
    try {
      const result = await dispatchTool(db, caller(tenant), call.name, call.args, origin);
      outcomes.set(call.label, typeof result.state === 'string' ? result.state : 'answered');
    } catch (error) {
      const problem = callerMessage(error);
      if (problem === null) throw error;
      outcomes.set(call.label, `refused: ${problem}`);
    }
  }
  expect(outcomes.size).toBe(planned.length);
  expect(Object.fromEntries(outcomes)).toMatchObject({
    list_projects: 'answered',
    'read_visibility_overview summary': 'unavailable',
    'read_site_health summary': 'unavailable',
    'read_prompt_metrics history': 'refused: view history needs prompt_id',
  });
});

it('refuses an unknown argument on every listed tool before any read', async () => {
  const tenant = await fixtures.tenant();
  const closed = testDatabase();
  await closed.destroy();
  const refusals = await Promise.all(
    calls(tenant).map((call) =>
      dispatchTool(
        closed,
        caller(tenant),
        call.name,
        { ...call.args, unexpected: true },
        origin,
      ).then(
        () => `${call.label}: accepted`,
        (error: unknown) => callerMessage(error) ?? `${call.label}: reached the database`,
      ),
    ),
  );
  expect([...new Set(refusals)]).toEqual([
    'Invalid arguments: arguments: Unrecognized key: "unexpected"',
  ]);
});

it('names an engine by the id results use and lists the ids when it is unknown', async () => {
  const tenant = await fixtures.tenant();
  const ads = (engine: string) =>
    dispatchTool(
      db,
      caller(tenant),
      'read_ai_ads',
      { project_id: tenant.projectId, engine },
      origin,
    );
  await expect(ads('openai')).rejects.toThrow(/engine: Unknown engine; use one of .*\bchatgpt\b/u);
  expect(await ads('chatgpt')).toMatchObject({ state: 'unavailable', reason: 'no_completed_run' });
});

it('adds reading notes to a first page with data, and the meaning of a reason when there is none', async () => {
  const tenant = await fixtures.tenant();
  const read = (name: string, args: Record<string, unknown> = {}) =>
    dispatchTool(db, caller(tenant), name, { project_id: tenant.projectId, ...args }, origin);
  expect(await read('read_integration_status')).toMatchObject({
    notes: [
      'Stages: not_connected, connected, importing, core_data_ready, analysis_ready or import_failed.',
      'Connecting a source happens in CiteLadder, not through this tool.',
    ],
  });
  const missing = await read('read_visibility_overview');
  expect(missing).toMatchObject({
    reason: 'no_completed_run',
    meaning: 'No run has finished yet.',
  });
  expect(missing).not.toHaveProperty('notes');
});

it('summarizes referral import quality per dataset instead of listing every day', async () => {
  const tenant = await fixtures.tenant();
  const window = { windowStart: '2026-09-01', windowEnd: '2026-09-02' };
  await fixtures.referralSnapshot(tenant, { ...window, sessions: 4 });
  const day = (date: string, flags: string[], excluded = 0) => ({
    day: date,
    revision: null,
    flags,
    artifact_ids: [],
    reporting_timezone: null,
    currency_code: null,
    excluded_hosts: excluded,
  });
  await db
    .updateTable('ai_referrals_snapshots')
    .set({
      metrics: JSON.stringify({
        referral_volume: [],
        referral_share: [],
        sources: [],
        analytics_quality: {
          ga4_channel_daily: [day('2026-09-01', ['unavailable']), day('2026-09-02', [], 3)],
        },
      }),
    })
    .where('project_id', '=', tenant.projectId)
    .execute();
  const read = await dispatchTool(
    db,
    caller(tenant),
    'read_ai_referrals',
    { project_id: tenant.projectId, start_date: window.windowStart, end_date: window.windowEnd },
    origin,
  );
  expect(read.analytics_quality).toEqual({
    ga4_channel_daily: { days: 2, days_by_flag: { unavailable: 1 }, excluded_hosts: 3 },
  });
});

it('keeps the tool list within its description and size budgets', () => {
  const longest = tools.toSorted((a, b) => b.description.length - a.description.length)[0];
  expect([
    longest?.name,
    (longest?.description.length ?? 0) <= mcpPolicy.tool_description_max_chars,
  ]).toEqual([longest?.name, true]);
  expect(Buffer.byteLength(JSON.stringify({ tools }))).toBeLessThanOrEqual(
    mcpPolicy.tool_list_max_bytes,
  );
});
