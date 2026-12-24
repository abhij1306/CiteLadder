import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { addDays, utcDay } from '../src/calendar-days.ts';
import { enqueueManualDemand } from '../src/demand/admission.ts';
import { BrandVocabulary, overrideClassification } from '../src/demand/classification.ts';
import { resolveOwnedPages } from '../src/demand/page-equivalence.ts';
import { buildQueryEvidence } from '../src/demand/query-evidence.ts';
import { recomputeDemand } from '../src/demand/snapshot.ts';
import { queryDetectorInputs } from '../src/demand/source.ts';
import { seedImport } from './referral-fixtures.ts';
import { SiteFixtures } from './site-health-fixtures.ts';
import { asOwner, testDatabase } from './support.ts';
import { importSeed, metric, task, tenant, WINDOW } from './traffic-fixtures.ts';

const db = testDatabase(),
  fixtures = new SiteFixtures(db),
  context = { db, maxAttempts: 3, checkCancelled: async () => {} };
const UNUSED = 'fact the reader does not use';
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

function recording() {
  const rows: unknown[] = [];
  const recorded = db.withPlugin({
    transformQuery: ({ node }) => node,
    transformResult: async ({ result }) => {
      rows.push(...result.rows);
      return result;
    },
  });
  return { recorded, rows };
}

describe('Demand page facts', () => {
  it('reads only the title, headings and main text of the matched pages', async () => {
    const seed = await fixtures.crawl();
    await fixtures.page(seed, '/page', {
      title: 'Widget guide',
      headings: { h1_texts: ['Widgets'] },
      primary_content_text: 'All about widgets',
      anchors: [{ url: UNUSED }],
    });
    const end = addDays(utcDay(new Date()), 1);
    const window: [string, string] = [addDays(end, -27), end];
    const imported = await seedImport(db, {
      ...seed,
      dataset: 'gsc_query_page_daily',
      window,
      provider: 'gsc',
    });
    const day = addDays(end, -4);
    await metric(db, imported, {
      date: day,
      values: ['widgets', 'https://example.test/page', day],
    });
    const scope = { ...seed, windowStart: window[0], windowEnd: window[1] };
    const snapshot = await buildQueryEvidence(db, scope);
    const { recorded, rows } = recording();
    expect(await queryDetectorInputs(recorded, scope, snapshot.id)).toMatchObject([
      {
        page_title: 'Widget guide',
        page_h1_texts: ['Widgets'],
        page_primary_content: 'All about widgets',
        page_content_usable: true,
      },
    ]);
    expect(JSON.stringify(rows)).toContain('Widget guide');
    expect(JSON.stringify(rows)).not.toContain(UNUSED);
  });

  it('proves a page variant by its redirect or declared canonical without loading the crawl facts', async () => {
    const seed = await fixtures.crawl();
    const variant = async (path: string, final: string, canonical: string) => {
      await fixtures.page(seed, `${path}/`, {
        canonical_url: canonical,
        anchors: [{ url: UNUSED }],
      });
      await asOwner((owner) =>
        owner
          .updateTable('site_fetch_artifacts')
          .set({ requested_url: `https://example.test${path}`, final_url: final })
          .where('crawl_id', '=', seed.crawlId)
          .where('requested_url', '=', `https://example.test${path}/`)
          .execute(),
      );
    };
    const url = (path: string) => `https://example.test${path}`;
    await variant('/moved', url('/moved/'), '');
    await variant('/declared', url('/declared'), url('/declared/'));
    await variant('/unproven', url('/unproven'), '');
    const { recorded, rows } = recording();
    const pages = await resolveOwnedPages(
      recorded,
      seed.workspaceId,
      seed.projectId,
      ['/moved', '/declared', '/unproven', '/moved/'].map(url),
    );
    expect(
      [...pages].map(([page, r]) => [page, r.outcome, r.candidates.map((c) => c.evidence)]),
    ).toEqual([
      [url('/moved/'), 'exact', [[]]],
      [url('/moved'), 'resolved', [['redirect']]],
      [url('/declared'), 'resolved', [['canonical']]],
      [url('/unproven'), 'ambiguous', [[]]],
    ]);
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain(UNUSED);
  });
});

describe('brand vocabulary', () => {
  it('matches whole words of any vocabulary term and keeps a bare one-word brand ambiguous', () => {
    const vocabulary = new BrandVocabulary({
      brand_name: 'Ridge',
      aliases: ['Ridge Wallet Co'],
      owned_domains: ['ridge-gear.example', 'https://www.shop.example/path'],
    });
    const classified = (query: string) => {
      const { classification, matched_terms } = vocabulary.classify(query);
      return [classification, matched_terms];
    };
    expect(classified('best ridge')).toEqual(['ambiguous', ['ridge']]);
    expect(classified('ridge wallet co. reviews')).toEqual([
      'ambiguous',
      ['ridge', 'ridge wallet co'],
    ]);
    expect(classified('RIDGE-GEAR straps')).toEqual(['branded', ['ridge', 'ridge gear']]);
    expect(classified('ridgegear straps')).toEqual(['branded', ['ridgegear']]);
    expect(classified('ridges and bridges')).toEqual(['non_branded', []]);
  });

  it('reads the owned domains once however many queries it classifies', () => {
    let reads = 0;
    const vocabulary = new BrandVocabulary({
      brand_name: 'Acme',
      aliases: [],
      get owned_domains() {
        reads += 1;
        return ['acme.example'];
      },
    });
    for (let i = 0; i < 20; i++) vocabulary.classify(`acme query ${i}`);
    expect(reads).toBe(1);
  });
});

describe('manual Demand admission', () => {
  it('derives its revision without loading the metric rows, and queues again only for changed inputs', async () => {
    const t = await tenant(db, fixtures);
    const seed = await importSeed(db, t, 'gsc_query_page_daily');
    for (let i = 0; i < 12; i++)
      await metric(db, seed, {
        values: [`stored query ${i}`, 'https://example.test/page', WINDOW[1]],
      });
    await recomputeDemand(await task(db, t, 'demand_snapshot_refresh'), context);
    const settle = () =>
      db
        .updateTable('analytics_tasks')
        .set({ status: 'succeeded' })
        .where('project_id', '=', t.projectId)
        .execute();
    await settle();
    const scope = { ...t, windowStart: WINDOW[0], windowEnd: WINDOW[1] };
    const { recorded, rows } = recording();
    const admit = (on = db) => on.transaction().execute((trx) => enqueueManualDemand(trx, scope));
    expect(await admit(recorded)).not.toBeNull();
    expect(rows.length).toBeLessThan(12);
    expect(JSON.stringify(rows)).not.toContain('stored query');
    await settle();
    expect(await admit()).toBeNull();
    for (const change of [
      () => overrideClassification(db, t, { query: 'stored query 1', classification: 'branded' }),
      () =>
        metric(db, seed, { values: ['new', 'https://example.test/page', WINDOW[1]], revision: 1 }),
      () =>
        db
          .updateTable('projects')
          .set({ brand_name: 'Renamed' })
          .where('id', '=', t.projectId)
          .execute(),
      () =>
        sql`insert into owned_domains (id, workspace_id, project_id, domain, created_at)
          values (gen_random_uuid(), ${t.workspaceId}, ${t.projectId}, 'new.example', now())`.execute(
          db,
        ),
    ]) {
      await change();
      expect(await admit()).not.toBeNull();
      await settle();
    }
    expect(await admit()).toBeNull();
  });
});
