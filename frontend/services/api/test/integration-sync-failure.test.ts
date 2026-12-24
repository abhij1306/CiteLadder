import { afterAll, beforeAll, expect, it } from 'vitest';

import { ApiError } from '../src/errors.ts';
import { IntegrationError } from '../src/integrations/client.ts';
import { integrationSettings } from '../src/integrations/config.ts';
import { getSyncRun } from '../src/integrations/sync.ts';
import { setLogSink } from '../src/logging.ts';
import { IntegrationWorker } from '../src/workers/integration-worker.ts';
import { seedIntegrationRun } from './integration-fixtures.ts';
import { Fixtures, testDatabase } from './support.ts';

const GENERIC = 'The sync could not finish. Try again later.';
const db = testDatabase();
const fixtures = new Fixtures(db);
let ownerId: string;

beforeAll(async () => {
  ownerId = await fixtures.user();
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const seedRun = () => seedIntegrationRun({ db, fixtures, ownerId, provider: 'gsc' });

it.each([
  [new Error('insert into "private_table" failed'), GENERIC, 'provider_api_error', 'private_table'],
  [
    { reason: 'recorded rejection', access_token: 'recorded-secret' },
    GENERIC,
    'provider_api_error',
    'recorded rejection',
  ],
  [
    new IntegrationError('payload_too_large', 'The page is too large'),
    'The page is too large',
    'payload_too_large',
    null,
  ],
  [
    new ApiError(403, 'Commerce is not included in your plan', {
      code: 'capability_not_granted',
    }),
    'Commerce is not included in your plan',
    'capability_not_granted',
    null,
  ],
])('stores only messages written for people: %s', async (failure, detail, code, logged) => {
  const target = await seedRun();
  const lines: string[] = [];
  const previous = setLogSink((line) => lines.push(line));
  try {
    await new IntegrationWorker(
      db,
      { page: () => Promise.reject(failure) },
      integrationSettings({}),
      async () => 'recorded-token',
      target,
    ).runOnce();
  } finally {
    setLogSink(previous);
  }
  const run = await db
    .selectFrom('integration_sync_runs')
    .select(['status', 'error_code', 'error_detail'])
    .where('id', '=', target.runId)
    .executeTakeFirstOrThrow();
  expect(run).toEqual({ status: 'failed', error_code: code, error_detail: detail });
  expect(lines.join()).not.toContain('recorded-secret');
  const detailLines = lines.filter((line) => line.includes('integration_sync_error'));
  expect(detailLines.map((line) => line.includes(String(logged)))).toEqual(logged ? [true] : []);
});
it.each([
  ['provider_api_error', 'insert into "private_table" failed', GENERIC],
  ['payload_too_large', 'The page is too large', 'The page is too large'],
  ['', '', ''],
])('reads a stored %s failure as people should see it', async (error_code, stored, shown) => {
  const target = await seedRun();
  await db
    .updateTable('integration_sync_runs')
    .set({ status: 'failed', error_code, error_detail: stored })
    .where('id', '=', target.runId)
    .execute();
  const run = await getSyncRun(db, target.workspaceId, target.connectionId, target.runId);
  expect(run?.error_detail).toBe(shown);
});
