import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readAiReferrals } from '../src/analytics/ai-referrals.ts';
import { policy } from '../src/config.ts';
import { aiTraffic } from '../src/config/ai-traffic.ts';
import { classifyReferrals } from '../src/referrals/classify.ts';
import { ingestReferrals } from '../src/referrals/ingest.ts';
import { refreshAiReferralsSnapshot } from '../src/referrals/snapshot.ts';
import { seedImport, type ImportSeed } from './referral-fixtures.ts';
import { Fixtures, testDatabase } from './support.ts';
import { metric, task, tenant, type Tenant } from './traffic-fixtures.ts';

const db = testDatabase(),
  fixtures = new Fixtures(db),
  days = ['2026-10-04', '2026-10-05', '2026-10-06'],
  window: [string, string] = ['2026-10-04', '2026-10-06'],
  context = { db, maxAttempts: 3, checkCancelled: async () => {} };
let t: Tenant, sources: ImportSeed;

beforeEach(async () => {
  t = await tenant(db, fixtures);
  sources = await seedImport(db, { ...t, dataset: 'ga4_source_medium_daily', window });
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const visit = (day: string, source: string, sessions: number) =>
  metric(db, sources, { date: day, values: [source, 'referral', day], metrics: { sessions } });
const landed = (day: string, path: string, sessions: number) =>
  metric(db, sources, {
    dataset: 'ga4_landing_daily',
    date: day,
    values: [path, 'chatgpt.com', 'referral', 'example.test', day],
    metrics: { sessions, keyEvents: 1 },
  });
async function classify() {
  const queued = {
    ...(await task(db, t, 'ingest_referrals', window)),
    payload: { import_artifact_id: sources.artifactId },
  };
  await ingestReferrals(queued, context);
  await classifyReferrals({ ...queued, task_kind: 'classify_referrals' }, context);
}
const refresh = async () =>
  refreshAiReferralsSnapshot(await task(db, t, 'ai_referrals_snapshot_refresh', window), context);
const read = async (granularity = 'day') =>
  (
    await readAiReferrals(db, {
      workspaceId: t.workspaceId,
      projectId: t.projectId,
      fromDate: window[0],
      toDate: window[1],
      rangeToken: null,
      granularity,
    })
  ).response;

describe('AI referral projection over several days', () => {
  it('adds the days up per window and granularity, and keeps a bounded sample of its provenance', async () => {
    await visit(days[0]!, 'chatgpt.com', 3);
    await visit(days[0]!, 'ordinary.example', 1);
    await visit(days[1]!, 'claude.ai', 5);
    await visit(days[2]!, 'chatgpt.com', 4);
    await visit(days[2]!, 'ordinary.example', 4);
    await landed(days[0]!, '/guide', 2);
    await landed(days[2]!, '/guide', 3);
    await landed(days[2]!, '/pricing', 1);
    await classify();
    const limit = policy.traffic.TRAFFIC_PROVENANCE_ID_LIMIT;
    policy.traffic.TRAFFIC_PROVENANCE_ID_LIMIT = 2;
    try {
      await refresh();
    } finally {
      policy.traffic.TRAFFIC_PROVENANCE_ID_LIMIT = limit;
    }
    const daily = await read();
    expect(daily.referral_volume.map((point) => point.value)).toEqual([3, 5, 4]);
    expect(daily.referral_share.map((point) => point.value)).toEqual([0.75, 1, 0.5]);
    expect(daily.sources.map((row) => [row.ai_source, row.sessions])).toEqual([
      ['chatgpt', 7],
      ['claude', 5],
    ]);
    expect((await read('week')).referral_volume).toEqual([
      { date: days[0], value: 3 },
      { date: days[1], value: 9 },
    ]);
    expect(daily.landing_pages.map((page) => [page.canonical_url, page.sessions])).toEqual([
      ['https://example.test/guide', 5],
      ['https://example.test/pricing', 1],
    ]);
    const stored = await db
      .selectFrom('ai_referrals_snapshots')
      .select(['metrics', 'source_classification_ids'])
      .where('project_id', '=', t.projectId)
      .where('granularity', '=', 'day')
      .where('preset_window_days', 'is', null)
      .executeTakeFirstOrThrow();
    expect(stored.source_classification_ids).toHaveLength(2);
    expect(stored.metrics).toMatchObject({ source_classification_count: 5 });
  });

  it('stores the landing totals of the window for the previous API release', async () => {
    await visit(days[0]!, 'chatgpt.com', 2);
    await visit(days[2]!, 'chatgpt.com', 4);
    await landed(days[0]!, '/guide', 2);
    await landed(days[2]!, '/guide', 3);
    await landed(days[2]!, '/pricing', 1);
    await classify();
    await refresh();
    const { metrics } = await db
      .selectFrom('ai_referrals_snapshots')
      .select('metrics')
      .where('project_id', '=', t.projectId)
      .where('granularity', '=', 'day')
      .where('preset_window_days', 'is', null)
      .executeTakeFirstOrThrow();
    const landing = [
      {
        canonical_url: 'https://example.test/guide',
        ai_source: 'chatgpt',
        sessions: 5,
        key_events: 2,
      },
      {
        canonical_url: 'https://example.test/pricing',
        ai_source: 'chatgpt',
        sessions: 1,
        key_events: 1,
      },
    ];
    expect(metrics).toMatchObject({ landing });
    expect((await read()).landing_pages).toMatchObject(landing);
  });

  it('lists the landing pages with the most sessions and counts them all', async () => {
    await visit(days[0]!, 'chatgpt.com', 6);
    await landed(days[0]!, '/small', 1);
    await landed(days[0]!, '/large', 3);
    await landed(days[0]!, '/medium', 2);
    await classify();
    await refresh();
    const limit = aiTraffic.max_landing_pages;
    aiTraffic.max_landing_pages = 2;
    try {
      const report = await read();
      expect(report.landing_page_count).toBe(3);
      expect(report.landing_pages.map((page) => page.canonical_url)).toEqual([
        'https://example.test/large',
        'https://example.test/medium',
      ]);
    } finally {
      aiTraffic.max_landing_pages = limit;
    }
  });
});

describe('dimension values the columns cannot hold', () => {
  it('counts a landing path that cannot be stored as unidentified and keeps the other pages', async () => {
    await visit(days[0]!, 'chatgpt.com', 6);
    await landed(days[0]!, '/guide', 1);
    await landed(days[0]!, '/a%00b', 2);
    await landed(days[0]!, `/${'é'.repeat(800)}`, 3);
    await classify();
    await refresh();
    const report = await read();
    expect(report.landing_pages.map((page) => page.canonical_url)).toEqual([
      'https://example.test/guide',
    ]);
    expect(report.unattributed_landing).toBe(5);
  });

  it('shortens an oversized session source and still classifies the rest of the import', async () => {
    const long = `${randomUUID()}${'x'.repeat(600)}`;
    await visit(days[0]!, long, 1);
    await visit(days[0]!, 'chatgpt.com', 6);
    await classify();
    await refresh();
    const events = await db
      .selectFrom('referral_events')
      .select('utm_source')
      .where('project_id', '=', t.projectId)
      .execute();
    expect(events.map((event) => event.utm_source.length).toSorted((a, b) => a - b)).toEqual([
      11, 512,
    ]);
    expect((await read()).referral_volume[0]?.value).toBe(6);
  });
});
