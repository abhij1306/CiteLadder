import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { asOwner, Fixtures, testDatabase } from './support.ts';
import { seedImport, seedProject, type ImportSeed } from './referral-fixtures.ts';
import { tenant, task, requests, type Tenant } from './traffic-fixtures.ts';
import { refreshTrafficSnapshot } from '../src/traffic/snapshot.ts';
import { buildQueryEvidence } from '../src/demand/query-evidence.ts';
import { ingestReferrals } from '../src/referrals/ingest.ts';
import { classifyReferrals } from '../src/referrals/classify.ts';
import { refreshAiReferralsSnapshot } from '../src/referrals/snapshot.ts';
import { partitionQuality, selectedPartition } from '../src/integrations/partitions.ts';
import { getAiReferrals } from '../src/analytics/ai-referrals.ts';
import { referrals as referralsRead } from '../src/mcp/evidence-traffic.ts';
import { pagesRead } from '../src/ai-traffic/pages.ts';
import { projectReferralDays } from '../src/referrals/days.ts';
import { referralExtras } from '../src/referrals/extras.ts';
import { policy } from '../src/config.ts';

const db = testDatabase(),
  fixtures = new Fixtures(db),
  day = '2026-10-02',
  window: [string, string] = [day, day];
const context = { db, maxAttempts: 3, checkCancelled: async () => {} };
let t: Tenant;
const providers = new Map<string, ImportSeed>();
beforeEach(async () => {
  t = await tenant(db, fixtures);
  providers.clear();
});

it('falls back from a legacy landing contract and flags wholly incompatible evidence', async () => {
  const current = await imported('ga4_landing_daily');
  await row(current, ['/guide', 'chatgpt.com', 'referral', 'example.test', day], {
    sessions: 4,
    keyEvents: 1,
  });
  const legacy = await imported('ga4_landing_daily', current, 1);
  await row(legacy, ['/guide', 'chatgpt.com', 'referral', day], { sessions: 100 });
  const oldDimensions = ['landingPage', 'sessionSource', 'sessionMedium', 'date'];
  await asOwner((owner) =>
    owner
      .updateTable('integration_import_artifacts')
      .set({ query_snapshot: JSON.stringify({ dimensions: oldDimensions }) })
      .where('id', '=', legacy.artifactId)
      .execute(),
  );
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId, start: day, end: day };
  const evidence = await projectReferralDays(db, scope, context.checkCancelled);
  expect(evidence.days.map((d) => [d.rows, [...d.artifactIds]])).toEqual([
    [1, [current.artifactId]],
  ]);
  expect(evidence.quality.ga4_landing_daily?.[0]).toMatchObject({
    revision: 0,
    flags: expect.arrayContaining(['extract_contract_mismatch', 'partition_fallback']),
  });
  await asOwner((owner) =>
    owner
      .updateTable('integration_import_artifacts')
      .set({ query_snapshot: JSON.stringify({ dimensions: oldDimensions }) })
      .where('id', '=', current.artifactId)
      .execute(),
  );
  const unavailable = await projectReferralDays(db, scope, context.checkCancelled);
  expect(unavailable.days.map((d) => d.rows)).toEqual([0]);
  expect(unavailable.quality.ga4_landing_daily?.[0]).toMatchObject({
    revision: null,
    flags: expect.arrayContaining(['extract_contract_mismatch', 'unavailable']),
  });
  expect(referralExtras(unavailable, day, day).unattributed_landing).toBeNull();
});

it('joins mixed-case owned hosts and bounds deduplicated snapshot provenance without losing rollup IDs', async () => {
  const importedLanding = await imported('ga4_landing_daily');
  const metricIds = [
    await row(
      importedLanding,
      ['/guide?token=removed', 'chatgpt.com', 'referral', 'ExAmPlE.TeSt', day],
      { sessions: 4, keyEvents: 1 },
    ),
    await row(importedLanding, ['/guide', 'chatgpt.com', 'referral', 'example.test', day], {
      sessions: 2,
    }),
  ];
  const sourceMedium = await imported('ga4_source_medium_daily');
  await row(sourceMedium, ['chatgpt.com', 'referral', day], { sessions: 4 });
  await classify(sourceMedium);
  const projected = await projectReferralDays(
    db,
    { workspaceId: t.workspaceId, projectId: t.projectId, start: day, end: day },
    context.checkCancelled,
  );
  expect(await landings()).toEqual([
    {
      canonical_url: 'https://example.test/guide',
      sessions: 6,
      source_metric_row_ids: metricIds.toSorted(),
    },
  ]);
  const limit = policy.traffic.TRAFFIC_PROVENANCE_ID_LIMIT;
  for (let i = 0; i < limit; i++) projected.days[0]!.artifactIds.add(randomUUID());
  const bounded = referralExtras(projected, day, day);
  expect(bounded.source_metric_row_count).toBe(3);
  expect(new Set(bounded.source_artifact_ids).size).toBe(limit);
  expect(bounded).not.toHaveProperty('source_metric_row_ids');
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});
const landings = () =>
  db
    .selectFrom('ai_referral_landing_daily')
    .select(['canonical_url', 'sessions', 'source_metric_row_ids'])
    .where('project_id', '=', t.projectId)
    .execute();
async function imported(dataset: string, previous?: ImportSeed, revision = 0) {
  const provider = dataset.split('_')[0]!,
    base = providers.get(provider);
  const existing = base
    ? await db
        .selectFrom('integration_sync_runs')
        .select('id')
        .where('connection_id', '=', base.connectionId)
        .where('resync_seq', '=', revision)
        .executeTakeFirst()
    : null;
  let seed: ImportSeed;
  if (existing && base) {
    const old = await db
      .selectFrom('integration_import_artifacts')
      .selectAll()
      .where('id', '=', base.artifactId)
      .executeTakeFirstOrThrow();
    const artifactId = randomUUID();
    await db
      .insertInto('integration_import_artifacts')
      .values({ ...old, id: artifactId, sync_run_id: existing.id, dataset })
      .execute();
    seed = { ...base, dataset, syncRunId: existing.id, artifactId };
  } else
    seed = await seedImport(db, {
      ...t,
      dataset,
      window,
      previous: previous ?? base,
      resyncSeq: revision,
      provider,
    });
  if (!base) providers.set(provider, seed);
  await asOwner((owner) =>
    owner
      .updateTable('integration_import_artifacts')
      .set({
        extract_metadata: JSON.stringify({
          timeZone: 'UTC',
          currencyCode: 'USD',
          analytics_quality: [],
          truncated: false,
        }),
      })
      .where('id', '=', seed.artifactId)
      .execute(),
  );
  return seed;
}
async function row(seed: ImportSeed, values: string[], metrics: Record<string, number>) {
  const run = await db
    .selectFrom('integration_sync_runs')
    .select(['resync_seq', 'property_ref'])
    .where('id', '=', seed.syncRunId)
    .executeTakeFirstOrThrow();
  const id = randomUUID();
  await db
    .insertInto('integration_metric_rows')
    .values({
      id,
      workspace_id: t.workspaceId,
      project_id: t.projectId,
      provider: seed.dataset.split('_')[0]!,
      property_ref: run.property_ref,
      dataset: seed.dataset,
      date: day,
      dimension_key: values.join(' | '),
      metrics: JSON.stringify(metrics),
      source_artifact_id: seed.artifactId,
      resync_seq: run.resync_seq,
      importer_version: '1',
      created_at: new Date(),
    })
    .execute();
  return id;
}
async function classify(seed: ImportSeed) {
  const queueTask = {
    ...(await task(db, t, 'ingest_referrals', window)),
    payload: { import_artifact_id: seed.artifactId },
  };
  await ingestReferrals(queueTask, context);
  await classifyReferrals({ ...queueTask, task_kind: 'classify_referrals' }, context);
}
it('queues an AI Referrals refresh after each referral artifact of one run is classified', async () => {
  const sources = await imported('ga4_source_medium_daily');
  const referrers = await imported('ga4_referrer_daily');
  expect(referrers.syncRunId).toBe(sources.syncRunId);
  const refreshes = () =>
    db
      .selectFrom('analytics_tasks')
      .select(sql<string>`payload->>'window_start'`.as('window_start'))
      .where('project_id', '=', t.projectId)
      .where('task_kind', '=', 'ai_referrals_snapshot_refresh')
      .execute();
  await classify(sources);
  expect(await refreshes()).toEqual([{ window_start: day }]);
  await classify(referrers);
  expect(await refreshes()).toEqual([{ window_start: day }, { window_start: day }]);
});

describe('A3 integration partition replacement', () => {
  it.each(['traffic', 'referrals'] as const)(
    'retries %s publication when a resync commits between projection scans',
    async (owner) => {
      const first = await imported(
        owner === 'traffic' ? 'gsc_day_daily' : 'ga4_source_medium_daily',
      );
      await row(
        first,
        owner === 'traffic' ? [day] : ['chatgpt.com', 'referral', day],
        owner === 'traffic'
          ? { clicks: 99, impressions: 100 }
          : { sessions: 9, engagedSessions: 5, keyEvents: 2 },
      );
      if (owner === 'referrals') await classify(first);
      const executor = owner === 'traffic' ? refreshTrafficSnapshot : refreshAiReferralsSnapshot;
      const queueTask = await task(
        db,
        t,
        owner === 'traffic' ? 'traffic_snapshot_refresh' : 'ai_referrals_snapshot_refresh',
        window,
      );
      let replaced = false;
      await expect(
        executor(queueTask, {
          ...context,
          checkCancelled: async (boundary) => {
            if (
              !replaced &&
              boundary === (owner === 'traffic' ? 'snapshot write' : 'classification batch')
            ) {
              replaced = true;
              await imported(first.dataset, first, 1);
            }
          },
        }),
      ).rejects.toThrow(/partitions changed/);
      const table = owner === 'traffic' ? 'traffic_snapshots' : 'ai_referrals_snapshots';
      expect(
        await db.selectFrom(table).select('id').where('project_id', '=', t.projectId).execute(),
      ).toEqual([]);
      await executor(queueTask, context);
      if (owner === 'traffic') {
        const response = await requests(db, t)(`performance?range=custom&from=${day}&to=${day}`);
        expect(response.body.selected.totals.clicks).toBe(0);
      } else {
        const response = await getAiReferrals(db, {
          workspaceId: t.workspaceId,
          projectId: t.projectId,
          fromDate: day,
          toDate: day,
          rangeToken: null,
          granularity: 'day',
        });
        expect(response.referral_volume).toEqual([{ date: day, value: 0 }]);
      }
    },
  );
  it('publishes traffic while another sync is still storing pages', async () => {
    const first = await imported('gsc_day_daily');
    await row(first, [day], { clicks: 99, impressions: 100 });
    const queueTask = await task(db, t, 'traffic_snapshot_refresh', window);
    let stored = false;
    await refreshTrafficSnapshot(queueTask, {
      ...context,
      checkCancelled: async (boundary) => {
        if (stored || boundary !== 'snapshot write') return;
        stored = true;
        const running = await imported('gsc_day_daily', first, 1);
        await asOwner((owner) =>
          owner
            .updateTable('integration_sync_runs')
            .set({ status: 'running', completed_at: null })
            .where('id', '=', running.syncRunId)
            .execute(),
        );
      },
    });
    const response = await requests(db, t)(`performance?range=custom&from=${day}&to=${day}`);
    expect([stored, response.body.selected.totals.clicks]).toEqual([true, 99]);
  });
  it('preserves pending classification and reports source key events, property currency and channel populations', async () => {
    const source = await imported('ga4_source_medium_daily');
    await row(source, ['chatgpt.com', 'referral', day], {
      sessions: 4,
      engagedSessions: 2,
      keyEvents: 1,
    });
    await row(source, ['ordinary.example', 'referral', day], {
      sessions: 16,
      engagedSessions: 10,
      keyEvents: 6,
    });
    await refreshAiReferralsSnapshot(
      await task(db, t, 'ai_referrals_snapshot_refresh', window),
      context,
    );
    const read = () =>
      getAiReferrals(db, {
        workspaceId: t.workspaceId,
        projectId: t.projectId,
        fromDate: day,
        toDate: day,
        rangeToken: null,
        granularity: 'day',
      });
    expect((await read()).referral_volume[0]?.value).toBeNull();
    await classify(source);
    const channel = await imported('ga4_channel_daily');
    await row(channel, ['Organic Search', day], { sessions: 10, engagedSessions: 5, keyEvents: 2 });
    await row(channel, ['Direct', day], { sessions: 10, engagedSessions: 7, keyEvents: 5 });
    const commerce = await imported('ga4_ecommerce_source_medium_daily');
    await row(commerce, ['chatgpt.com', 'referral', day], {
      sessions: 4,
      transactions: 2,
      purchaseRevenue: 15.5,
    });
    const attributed = await imported('ga4_attributed_source_medium_daily');
    await row(attributed, ['chatgpt.com', 'referral', day], { purchaseRevenue: 30, keyEvents: 3 });
    await row(attributed, ['ordinary.example', 'referral', day], {
      purchaseRevenue: 99,
      keyEvents: 9,
    });
    await classify(attributed);
    const landing = await imported('ga4_landing_daily');
    await row(landing, ['/priced', 'chatgpt.com', 'referral', 'example.test', day], {
      sessions: 3,
      keyEvents: 1,
      purchaseRevenue: 12,
    });
    await row(landing, ['/legacy', 'chatgpt.com', 'referral', 'example.test', day], {
      sessions: 1,
      keyEvents: 0,
    });
    const items = await imported('ga4_item_source_medium_daily');
    const aiItem = await row(items, ['SKU | 1', 'chatgpt.com', 'referral', day], {
      itemRevenue: 20,
      itemsPurchased: 2,
    });
    await row(items, ['SKU | 1', 'ordinary.example', 'referral', day], {
      itemRevenue: 50,
      itemsPurchased: 5,
    });
    await row(items, ['SKU-2', 'ordinary.example', 'referral', day], {
      itemRevenue: 8,
      itemsPurchased: 1,
    });
    await row(items, ['SKU-3', 'chatgpt.com', 'referral', day], {
      itemRevenue: 0,
      itemsPurchased: 0,
    });
    await refreshAiReferralsSnapshot(
      await task(db, t, 'ai_referrals_snapshot_refresh', window),
      context,
    );
    const result = await read();
    expect(result.currency_code).toBe('USD');
    expect(result.source_measures).toEqual([
      {
        ai_source: 'chatgpt',
        sessions: 4,
        key_events: 1,
        engagement_rate: 0.5,
        transactions: 2,
        purchase_revenue: 15.5,
        attributed_key_events: 3,
        attributed_purchase_revenue: 30,
      },
    ]);
    expect(
      result.landing_pages
        .map((page) => [page.canonical_url, page.purchase_revenue])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual([
      ['https://example.test/legacy', null],
      ['https://example.test/priced', 12],
    ]);
    const owned = (
      table: 'ga4_item_revenue_days' | 'ga4_item_revenue_daily' | 'ai_referral_landing_daily',
    ) =>
      db
        .selectFrom(table)
        .where('workspace_id', '=', t.workspaceId)
        .where('project_id', '=', t.projectId)
        .where('reporting_date', '=', sql<Date>`${day}::date`);
    expect(
      await owned('ga4_item_revenue_days')
        .select(['complete', 'currency_code', 'item_rows'])
        .execute(),
    ).toEqual([{ complete: true, currency_code: 'USD', item_rows: 3 }]);
    expect(
      await owned('ga4_item_revenue_daily')
        .select(['item_id', 'ai_item_revenue', 'ai_items_purchased', 'source_metric_row_ids'])
        .execute(),
    ).toEqual([
      {
        item_id: 'SKU | 1',
        ai_item_revenue: 20,
        ai_items_purchased: 2,
        source_metric_row_ids: [aiItem],
      },
    ]);
    expect(
      await owned('ai_referral_landing_daily')
        .select(['display_path', 'purchase_revenue'])
        .orderBy('display_path')
        .execute(),
    ).toEqual([
      { display_path: '/legacy', purchase_revenue: null },
      { display_path: '/priced', purchase_revenue: 12 },
    ]);
    expect(result.channel_comparison).toEqual([
      { channel: 'AI referrals', sessions: 4, key_events: 1, engagement_rate: 0.5 },
      { channel: 'Organic Search', sessions: 10, key_events: 2, engagement_rate: 0.5 },
      { channel: 'All other sessions', sessions: 6, key_events: 4, engagement_rate: 5 / 6 },
    ]);
  });
  it('counts an unknown GA4 AI Assistant source in the headline but not as a named source row', async () => {
    const source = await imported('ga4_source_medium_daily');
    await row(source, ['chatgpt.com', 'referral', day], { sessions: 3 });
    await row(source, ['newassistant.example', 'ai-assistant', day], { sessions: 2 });
    await classify(source);
    await refreshAiReferralsSnapshot(
      await task(db, t, 'ai_referrals_snapshot_refresh', window),
      context,
    );
    const result = await getAiReferrals(db, {
      workspaceId: t.workspaceId,
      projectId: t.projectId,
      fromDate: day,
      toDate: day,
      rangeToken: null,
      granularity: 'day',
    });
    expect([result.referral_volume, result.sources.map((s) => [s.ai_source, s.sessions])]).toEqual([
      [{ date: day, value: 5 }],
      [['chatgpt', 3]],
    ]);
  });
  it('counts the persisted classification in the headline, landing pages and Performance until reclassification', async () => {
    const source = await imported('ga4_source_medium_daily');
    await row(source, ['ordinary.example', 'referral', day], {
      sessions: 7,
      engagedSessions: 3,
      keyEvents: 1,
    });
    await classify(source);
    await db
      .updateTable('referral_classifications')
      .set({ is_ai_referral: true, ai_source: 'chatgpt' })
      .where('project_id', '=', t.projectId)
      .execute();
    const landing = await imported('ga4_landing_daily');
    await row(landing, ['/guide', 'ordinary.example', 'referral', 'example.test', day], {
      sessions: 7,
      engagedSessions: 3,
      keyEvents: 1,
    });
    await row(landing, ['/pricing', 'ordinary.example', 'referral', 'example.test', day], {
      sessions: 9,
      engagedSessions: 3,
      keyEvents: 0,
    });
    await refreshAiReferralsSnapshot(
      await task(db, t, 'ai_referrals_snapshot_refresh', window),
      context,
    );
    const referrals = await getAiReferrals(db, {
      workspaceId: t.workspaceId,
      projectId: t.projectId,
      fromDate: day,
      toDate: day,
      rangeToken: null,
      granularity: 'day',
    });
    expect(referrals.referral_volume).toEqual([{ date: day, value: 7 }]);
    const named = await referralsRead(
      { db, scope: { workspaceId: t.workspaceId, projectId: t.projectId }, origin: '' },
      { start_date: day, end_date: day },
    );
    expect([
      referrals.landing_pages.map((page) => [page.canonical_url, 'url_hash' in page]).toSorted(),
      (named.landing_pages as Record<string, unknown>[]).map((page) => [
        page.canonical_url,
        page.sessions,
        'url_hash' in page,
      ]),
      named.landing_page_count,
    ]).toEqual([
      [
        ['https://example.test/guide', true],
        ['https://example.test/pricing', true],
      ],
      [
        ['https://example.test/pricing', 9, false],
        ['https://example.test/guide', 7, false],
      ],
      2,
    ]);
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh', window), context);
    const performance = await requests(db, t)(`performance?range=custom&from=${day}&to=${day}`);
    expect(performance.body.selected.totals.sessions).toBe(7);
  });
  it('carries flagged GA4 zeros as unavailable into landing, channel and Performance projections', async () => {
    const landing = await imported('ga4_landing_daily'),
      source = await imported('ga4_source_medium_daily'),
      channel = await imported('ga4_channel_daily');
    await row(landing, ['/zero', 'chatgpt.com', 'referral', 'example.test', day], {
      sessions: 0,
      engagedSessions: 0,
      keyEvents: 0,
    });
    await row(source, ['chatgpt.com', 'referral', day], {
      sessions: 0,
      engagedSessions: 0,
      keyEvents: 0,
    });
    await classify(source);
    await row(channel, ['Organic Search', day], { sessions: 0, engagedSessions: 0, keyEvents: 0 });
    for (const artifact of [landing, source, channel])
      await asOwner((owner) =>
        owner
          .updateTable('integration_import_artifacts')
          .set({
            extract_metadata: JSON.stringify({
              timeZone: 'UTC',
              analytics_quality: ['thresholding'],
            }),
          })
          .where('id', '=', artifact.artifactId)
          .execute(),
      );
    await refreshAiReferralsSnapshot(
      await task(db, t, 'ai_referrals_snapshot_refresh', window),
      context,
    );
    const result = await getAiReferrals(db, {
      workspaceId: t.workspaceId,
      projectId: t.projectId,
      fromDate: day,
      toDate: day,
      rangeToken: null,
      granularity: 'day',
    });
    expect(result.landing_pages[0]).toMatchObject({ sessions: null, key_events: null });
    expect(result.unattributed_landing).toBeNull();
    expect(
      result.channel_comparison.every(
        (r) => r.sessions === null && r.key_events === null && r.engagement_rate === null,
      ),
    ).toBe(true);
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh', window), context);
    const performance = await requests(db, t)(`performance?range=custom&from=${day}&to=${day}`);
    expect(performance.body.selected.totals).toMatchObject({ sessions: null, key_events: null });
    expect(performance.body.coverage.analytics_quality.ga4_landing_daily?.[0]?.flags).toContain(
      'thresholding',
    );
  });
  it('replaces disappearing Performance and Demand identities, including an empty complete partition', async () => {
    const gsc = await imported('gsc_day_daily');
    await row(gsc, [day], { clicks: 99, impressions: 100 });
    await imported('gsc_day_daily', gsc, 1);
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh', window), context);
    const response = await requests(db, t)(`performance?range=custom&from=${day}&to=${day}`);
    expect(response.body.selected.totals.clicks).toBe(0);
    const query = await imported('gsc_query_page_daily');
    const gone = await row(query, ['gone', 'https://example.test/gone', day], {
      clicks: 1,
      impressions: 20,
      position: 12,
    });
    const newer = await imported('gsc_query_page_daily', query, 1);
    const retained = await row(newer, ['retained', 'https://example.test/retained', day], {
      clicks: 2,
      impressions: 30,
      position: 11,
    });
    const projection = await db.transaction().execute((trx) =>
      buildQueryEvidence(trx, {
        workspaceId: t.workspaceId,
        projectId: t.projectId,
        windowStart: day,
        windowEnd: day,
      }),
    );
    expect(projection.source_metric_row_ids).toEqual([retained]);
    expect(projection.source_metric_row_ids).not.toContain(gone);
  });
  it('replaces disappearing Referrals and landing rows without summing old revisions', async () => {
    const first = await imported('ga4_source_medium_daily');
    await row(first, ['chatgpt.com', 'referral', day], {
      sessions: 9,
      engagedSessions: 5,
      keyEvents: 2,
    });
    await classify(first);
    const landing = await imported('ga4_landing_daily');
    await row(landing, ['/gone', 'chatgpt.com', 'referral', 'example.test', day], {
      sessions: 9,
      keyEvents: 2,
      engagedSessions: 5,
    });
    await refreshAiReferralsSnapshot(
      await task(db, t, 'ai_referrals_snapshot_refresh', window),
      context,
    );
    const newer = await imported('ga4_source_medium_daily', first, 1);
    await row(newer, ['ordinary.example', 'referral', day], {
      sessions: 10,
      engagedSessions: 5,
      keyEvents: 1,
    });
    await classify(newer);
    await imported('ga4_landing_daily', landing, 1);
    expect(
      (
        await pagesRead(
          db,
          { workspaceId: t.workspaceId, projectId: t.projectId },
          { start_date: day, end_date: day },
        )
      ).items[0]?.referrals,
    ).toMatchObject({ state: 'flagged', value: 9, reason: 'projection_pending' });
    await refreshAiReferralsSnapshot(
      await task(db, t, 'ai_referrals_snapshot_refresh', window),
      context,
    );
    const result = await getAiReferrals(db, {
      workspaceId: t.workspaceId,
      projectId: t.projectId,
      fromDate: day,
      toDate: day,
      rangeToken: null,
      granularity: 'day',
    });
    expect(result.referral_volume).toEqual([{ date: day, value: 0 }]);
    expect(result.landing_pages).toEqual([]);
    expect(
      await db
        .selectFrom('ai_referral_landing_daily')
        .select('id')
        .where('project_id', '=', t.projectId)
        .execute(),
    ).toEqual([]);
  });
  it('keeps the selected partition clean while a newer run is in flight, failed or cancelled, and falls back from a truncated one', async () => {
    const first = await imported('ga4_source_medium_daily');
    await row(first, ['ordinary.example', 'referral', day], {
      sessions: 10,
      engagedSessions: 5,
      keyEvents: 0,
    });
    await classify(first);
    const newer = await imported('ga4_source_medium_daily', first, 1);
    await row(newer, ['chatgpt.com', 'referral', day], { sessions: 100 });
    const scope = { workspaceId: t.workspaceId, projectId: t.projectId, start: day, end: day };
    const quality = async () => {
      const [only] = await partitionQuality(db, scope, first.dataset);
      return { revision: only?.revision, flags: only?.flags };
    };
    for (const status of ['running', 'retry_wait', 'failed', 'cancelled']) {
      await db
        .updateTable('integration_sync_runs')
        .set({ status })
        .where('id', '=', newer.syncRunId)
        .execute();
      expect(
        (
          await db
            .selectFrom('integration_metric_rows')
            .select('resync_seq')
            .where('project_id', '=', t.projectId)
            .where(selectedPartition(t))
            .execute()
        ).map((r) => r.resync_seq),
      ).toEqual([0]);
      expect([status, await quality()]).toEqual([status, { revision: 0, flags: [] }]);
    }
    const aiReferralVolume = async () => {
      await refreshAiReferralsSnapshot(
        await task(db, t, 'ai_referrals_snapshot_refresh', window),
        context,
      );
      const read = await getAiReferrals(db, {
        workspaceId: t.workspaceId,
        projectId: t.projectId,
        fromDate: day,
        toDate: day,
        rangeToken: null,
        granularity: 'day',
      });
      return read.referral_volume[0]?.value;
    };
    expect(await aiReferralVolume()).toBe(0);
    const truncated = await imported(first.dataset, first, 2);
    await asOwner((owner) =>
      owner
        .updateTable('integration_import_artifacts')
        .set({
          extract_metadata: JSON.stringify({
            truncated: true,
            analytics_quality: ['invalid_rows'],
          }),
        })
        .where('id', '=', truncated.artifactId)
        .execute(),
    );
    expect(await quality()).toEqual({ revision: 0, flags: ['partition_fallback'] });
    expect(await aiReferralVolume()).toBe(0);
  });
  it('classifies session-attributed landings, excludes other hosts and redacted paths, and scopes reads to the workspace', async () => {
    const landing = await imported('ga4_landing_daily');
    const base = { sessions: 3, engagedSessions: 2, keyEvents: 1 };
    await row(landing, ['/guide?secret=x', 'chatgpt.com', 'referral', 'example.test', day], base);
    await row(landing, ['/guide', 'chatgpt.com', 'referral', 'foreign.test', day], base);
    await row(landing, ['(not set)', 'claude.ai', 'referral', 'example.test', day], base);
    await row(landing, ['/ordinary', 'not-ai', 'referral', 'example.test', day], base);
    const source = await imported('ga4_source_medium_daily');
    for (const referrer of ['chatgpt.com', 'claude.ai', 'not-ai'])
      await row(source, [referrer, 'referral', day], base);
    await classify(source);
    await refreshAiReferralsSnapshot(
      await task(db, t, 'ai_referrals_snapshot_refresh', window),
      context,
    );
    const rows = await db
      .selectFrom('ai_referral_landing_daily')
      .selectAll()
      .where('workspace_id', '=', t.workspaceId)
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      canonical_url: 'https://example.test/guide',
      ai_source: 'chatgpt',
      sessions: 3,
      key_events: 1,
    });
    const foreign = await tenant(db, fixtures);
    const otherProject = await seedProject(db, t.workspaceId);
    const foreignTask = {
      ...(await task(db, { ...t, projectId: otherProject }, 'ingest_referrals', window)),
      payload: { import_artifact_id: landing.artifactId },
    };
    await expect(ingestReferrals(foreignTask, context)).rejects.toThrow(/unknown import artifact/);
    const result = await getAiReferrals(db, {
      workspaceId: foreign.workspaceId,
      projectId: t.projectId,
      fromDate: day,
      toDate: day,
      rangeToken: null,
      granularity: 'day',
    });
    expect(result.landing_pages).toEqual([]);
    const own = await getAiReferrals(db, {
      workspaceId: t.workspaceId,
      projectId: t.projectId,
      fromDate: day,
      toDate: day,
      rangeToken: null,
      granularity: 'day',
    });
    expect(own.unattributed_landing).toBe(3);
  });
});
