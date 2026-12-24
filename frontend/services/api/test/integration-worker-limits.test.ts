import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { IntegrationError, type IntegrationClient } from '../src/integrations/client.ts';
import { integrationSettings } from '../src/integrations/config.ts';
import { IntegrationWorker } from '../src/workers/integration-worker.ts';
import { seedIntegrationRun } from './integration-fixtures.ts';
import { Fixtures, testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new Fixtures(db);
const settings = { ...integrationSettings({}), sync_page_size: 2 };
let ownerId: string;

beforeAll(async () => {
  ownerId = await fixtures.user();
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

function seedRun(provider: 'gsc' | 'ga4' = 'gsc') {
  return seedIntegrationRun({ db, fixtures, ownerId, provider });
}

function runWorker(
  run: { workspaceId: string; runId: string },
  client: Pick<IntegrationClient, 'page'>,
  workerSettings: typeof settings = settings,
) {
  return new IntegrationWorker(db, client, workerSettings, async () => 'recorded-token', {
    workspaceId: run.workspaceId,
    runId: run.runId,
  });
}

describe('integration worker limits', () => {
  it.each([
    [
      'a lost lock race',
      Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' }),
    ],
    ['a database read timeout', new Error('Query read timeout')],
    [
      'a statement timeout',
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
    ],
    [
      'a database restart',
      Object.assign(new Error('terminating connection due to administrator command'), {
        code: '57P01',
      }),
    ],
    ['a full pool', new Error('timeout exceeded when trying to connect')],
  ])('retries a run after %s instead of failing it', async (_label, failure) => {
    const target = await seedRun();
    const client = { page: vi.fn(async () => Promise.reject(failure)) };
    await runWorker(target, client).runOnce();
    expect(
      await db
        .selectFrom('integration_sync_runs')
        .select(['status', 'completed_at'])
        .where('id', '=', target.runId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: 'retry_wait', completed_at: null });
  });

  it('fails a run whose database trouble outlasts its attempts', async () => {
    const target = await seedRun();
    const timeout = Object.assign(new Error('statement timeout'), { code: '57014' });
    const client = { page: vi.fn(async () => Promise.reject(timeout)) };
    const statuses: string[] = [];
    for (let attempt = 0; attempt < 6 && statuses.at(-1) !== 'failed'; attempt++) {
      await db
        .updateTable('integration_sync_runs')
        .set({ available_at: new Date(0) })
        .where('id', '=', target.runId)
        .execute();
      await runWorker(target, client).runOnce();
      const { status } = await db
        .selectFrom('integration_sync_runs')
        .select('status')
        .where('id', '=', target.runId)
        .executeTakeFirstOrThrow();
      statuses.push(status);
    }
    expect(statuses.at(0)).toBe('retry_wait');
    expect(statuses.at(-1)).toBe('failed');
    expect(client.page).toHaveBeenCalledTimes(statuses.length);
  });

  it.each([
    ['a lost lock race', Object.assign(new Error('lock timeout'), { code: '55P03' }), 30],
    [
      'a provider quota without Retry-After',
      new IntegrationError(
        'rate_limited',
        'Integration provider returned HTTP 429',
        true,
        null,
        429,
      ),
      900,
    ],
  ])('waits after %s before retrying', async (_label, failure, seconds) => {
    const target = await seedRun();
    const client = { page: vi.fn(async () => Promise.reject(failure)) };
    await runWorker(target, client).runOnce();
    expect(
      await db
        .selectFrom('integration_sync_runs')
        .select(sql<number>`extract(epoch from available_at - updated_at)::int`.as('delay'))
        .where('id', '=', target.runId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ delay: seconds });
  });

  it('stops each dataset at the row cap and still completes the run', async () => {
    const target = await seedRun();
    const client = {
      page: vi.fn(async () => ({
        payload: {
          rows: [
            { keys: ['2026-07-20', 'https://example.test/a'], clicks: 2 },
            { keys: ['2026-07-20', 'https://example.test/b'], clicks: 1 },
          ],
        },
        rawRowCount: 2,
      })),
    };
    await runWorker(target, client, { ...settings, sync_max_rows_per_dataset: 4 }).runOnce();
    const pages = await db
      .selectFrom('integration_import_artifacts')
      .select(['dataset', (eb) => eb.fn.countAll<number>().as('pages')])
      .where('sync_run_id', '=', target.runId)
      .groupBy('dataset')
      .execute();
    expect(new Set(pages.map((row) => Number(row.pages)))).toEqual(new Set([2]));
    const flags = await db
      .selectFrom('integration_import_artifacts')
      .select([
        sql<string>`query_snapshot->>'startRow'`.as('start_row'),
        sql<string>`extract_metadata->>'capped'`.as('capped'),
      ])
      .where('sync_run_id', '=', target.runId)
      .execute();
    expect(new Set(flags.map((row) => `${row.start_row}:${row.capped}`))).toEqual(
      new Set(['0:false', '2:true']),
    );
    expect(
      await db
        .selectFrom('integration_sync_runs')
        .select('status')
        .where('id', '=', target.runId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: 'succeeded' });
  });

  it.each([
    ['on_demand', ['ga4_page_window_30d:2026-06-22:2026-07-21:/pricing:2026-07-21']],
    ['backfill', []],
  ])('imports GA4 window reports per preset on a %s run only', async (kind, expected) => {
    const target = await seedIntegrationRun({ db, fixtures, ownerId, provider: 'ga4' });
    await db
      .updateTable('integration_sync_runs')
      .set({ sync_kind: kind })
      .where('id', '=', target.runId)
      .execute();
    const client = {
      page: vi.fn(async (_provider, _token, _property, template: { dataset: string }) => ({
        payload: {
          rows: template.dataset.startsWith('ga4_page_window')
            ? [
                {
                  dimensionValues: [{ value: '/pricing' }],
                  metricValues: [{ value: '9' }, { value: '7' }, { value: '12' }, { value: '5' }],
                },
              ]
            : [],
        },
        rawRowCount: template.dataset.startsWith('ga4_page_window') ? 1 : 0,
      })),
    };
    await runWorker(target, client).runOnce();
    const rows = await db
      .selectFrom('integration_metric_rows as row')
      .innerJoin(
        'integration_import_artifacts as artifact',
        'artifact.id',
        'row.source_artifact_id',
      )
      .select([
        'row.dataset',
        'row.dimension_key',
        sql<string>`to_char(row.date, 'YYYY-MM-DD')`.as('day'),
        sql<string>`artifact.query_snapshot->'date_range'->>'start'`.as('start'),
        sql<string>`artifact.query_snapshot->'date_range'->>'end'`.as('end'),
      ])
      .where('row.workspace_id', '=', target.workspaceId)
      .where('row.dataset', '=', 'ga4_page_window_30d')
      .execute();
    expect(
      rows.map((row) => `${row.dataset}:${row.start}:${row.end}:${row.dimension_key}:${row.day}`),
    ).toEqual(expected);
  });

  it('caps GA4 window reports at the smaller window cap', async () => {
    const target = await seedRun('ga4');
    const client = {
      page: vi.fn(async () => ({
        payload: {
          rows: [
            { dimensionValues: [{ value: 'a' }], metricValues: [{ value: '1' }] },
            { dimensionValues: [{ value: 'b' }], metricValues: [{ value: '1' }] },
          ],
        },
        rawRowCount: 2,
      })),
    };
    await runWorker(target, client, {
      ...settings,
      sync_max_rows_per_dataset: 4,
      sync_max_rows_per_window: 2,
    }).runOnce();
    const pages = await db
      .selectFrom('integration_import_artifacts')
      .select(['dataset', (eb) => eb.fn.countAll<number>().as('pages')])
      .where('sync_run_id', '=', target.runId)
      .groupBy('dataset')
      .execute();
    const byKind = (window: boolean) =>
      new Set(
        pages
          .filter((row) => /_\d+d$/u.test(row.dataset) === window)
          .map((row) => Number(row.pages)),
      );
    expect([byKind(true), byKind(false)]).toEqual([new Set([1]), new Set([2])]);
  });
});
