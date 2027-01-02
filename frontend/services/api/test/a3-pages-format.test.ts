import { sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { SiteFixtures } from './site-health-fixtures.ts';
import { asOwner, testDatabase } from './support.ts';
import { hash } from '../src/crypto-text.ts';
import { pagesRead } from '../src/ai-traffic/pages.ts';
import { pageDataset, type JoinedPage } from '../src/ai-traffic/pages-data.ts';
import { pageSorts } from '../src/ai-traffic/page-order.ts';
import { indexedScans, recordStatements } from './statement-log.ts';

const db = testDatabase(),
  fixtures = new SiteFixtures(db);
const day = new Date(Date.now() - 86400000 * 2).toISOString().slice(0, 10);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

describe('Pages path formatting', () => {
  it('derives the same path, folder and resource class on a page as under a filter', async () => {
    const seed = await fixtures.crawl();
    for (const path of ['/known', '/docs/Guides/Deep/News.RSS', '/robots.txt'])
      await fixtures.page(seed, path, {}, { observed: true });
    const scope = { workspaceId: seed.workspaceId, projectId: seed.projectId };
    const shape = async (extra: Record<string, string>) =>
      (
        await pagesRead(db, scope, { start_date: day, end_date: day, sort: 'url_asc', ...extra })
      ).items.map((r) => [r.display_path, r.folder, r.resource_class]);
    expect(await shape({})).toEqual([
      ['/docs/Guides/Deep/News.RSS', '/docs/Guides', 'feed'],
      ['/known', '/known', 'page'],
      ['/robots.txt', '/robots.txt', 'robots'],
    ]);
    expect(await shape({ resource_class: 'feed' })).toEqual([
      ['/docs/Guides/Deep/News.RSS', '/docs/Guides', 'feed'],
    ]);
    expect(await shape({ folder: '/robots.txt' })).toEqual([
      ['/robots.txt', '/robots.txt', 'robots'],
    ]);
  });
});

describe('Pages findings', () => {
  it('counts the same open findings for a shown page whether or not the sort reads every page', async () => {
    const seed = await fixtures.crawl();
    const flagged = await fixtures.page(seed, '/flagged', {}, { observed: true });
    await fixtures.page(seed, '/clean', {}, { observed: true });
    const evaluationId = await fixtures.evaluation(
      seed,
      flagged,
      'technical.client_side_redirect',
      'missing',
    );
    await fixtures.issue(seed, flagged, 'technical.client_side_redirect', evaluationId);
    const scope = { workspaceId: seed.workspaceId, projectId: seed.projectId };
    const findings = async (extra: Record<string, string>) =>
      (await pagesRead(db, scope, { start_date: day, end_date: day, ...extra })).items.map((r) => [
        r.display_path,
        r.findings.value,
      ]);
    expect(await findings({ sort: 'url_asc' })).toEqual([
      ['/clean', 0],
      ['/flagged', 1],
    ]);
    expect(await findings({ sort: 'url_asc', folder: '/flagged' })).toEqual([['/flagged', 1]]);
    expect(await findings({ sort: 'findings_desc' })).toEqual([
      ['/flagged', 1],
      ['/clean', 0],
    ]);
    expect(await findings({ sort: 'url_asc', signal: 'findings' })).toEqual([['/flagged', 1]]);
  });
});

describe('Pages sorted by a daily measure', () => {
  it('walks one page at a time in the order and with the figures of the full read', async () => {
    const seed = await fixtures.crawl();
    await fixtures.page(seed, '/unmeasured', {}, { observed: true });
    const scope = { workspaceId: seed.workspaceId, projectId: seed.projectId };
    const measured = [
      { path: '/guide', clicks: 5 },
      { path: '/search-only', clicks: 9 },
      { path: '/tied', clicks: 5 },
    ];
    const daily = (path: string) => ({
      id: randomUUID(),
      workspace_id: seed.workspaceId,
      project_id: seed.projectId,
      reporting_date: day,
      url_hash: hash(`https://example.test${path}`),
      canonical_url: `https://example.test${path}`,
      source_metric_row_ids: '[]',
      formula_version: 'fixture',
    });
    await db
      .insertInto('search_console_page_daily')
      .values(
        measured.map(({ path, clicks }) => ({
          ...daily(path),
          clicks,
          impressions: 10,
          position_weighted: 20,
          position_impressions: 10,
        })),
      )
      .execute();
    await db
      .insertInto('organic_landing_daily')
      .values({ ...daily('/guide'), sessions: 7, key_events: 0 })
      .execute();
    const options = { start_date: day, end_date: day, sort: 'clicks_desc' };
    const full = await pagesRead(db, scope, { ...options, limit: 100 });
    expect(full.items.map((row) => row.search_clicks.value)).toEqual([9, 5, 5, null]);
    const walked: typeof full.items = [];
    for (let cursor: string | null | undefined; cursor !== null;) {
      const page = await pagesRead(db, scope, { ...options, limit: 1, cursor }); // NOSONAR
      walked.push(...page.items);
      cursor = page.next_cursor;
    }
    expect(walked).toEqual(full.items);
    expect(walked.find((row) => row.display_path === '/guide')?.organic_sessions.value).toBe(7);
  });
});

describe('Pages read one page at a time', () => {
  const urlOf = (path: string) => `https://example.test${path}`;

  async function trafficFromEverySource() {
    const seed = await fixtures.crawl();
    const ids = { workspace_id: seed.workspaceId, project_id: seed.projectId };
    for (const path of ['/docs/known', '/feeds/known.rss', '/quiet'])
      await fixtures.page(seed, path, {}, { observed: true });
    const flagged = await fixtures.page(seed, '/docs/flagged', {}, { observed: true });
    const rule = 'technical.client_side_redirect';
    await fixtures.issue(
      seed,
      flagged,
      rule,
      await fixtures.evaluation(seed, flagged, rule, 'missing'),
    );
    const daily = (path: string) => ({
      ...ids,
      id: randomUUID(),
      reporting_date: day,
      url_hash: hash(urlOf(path)),
      canonical_url: urlOf(path),
      formula_version: 'fixture',
    });
    const placed = (path: string, folder: string) => ({
      ...daily(path),
      reporting_timezone: 'UTC',
      display_path: path,
      folder,
      resource_class: 'page',
    });
    const at = new Date(`${day}T12:00:00Z`);
    const visit = (path: string, requests: number) => ({
      ...placed(path, '/stored'),
      bot_id: 'gptbot',
      identity_key: hash(path),
      identity: 'exact',
      verification: 'verified',
      status_code: 200,
      requests,
      first_seen_at: at,
      last_seen_at: at,
      source_batch_ids: '[]',
      verification_reasons: '[]',
    });
    await db
      .insertInto('bot_activity_daily')
      .values([
        visit('/docs/known', 4),
        visit('/crawled-only', 4),
        { ...visit('/no-address', 9), canonical_url: null },
      ])
      .execute();
    const landing = (path: string, revenue: number | null) => ({
      ...placed(path, '/landed'),
      ai_source: 'chatgpt.com',
      sessions: 3,
      engaged_sessions: 1,
      key_events: 0.5,
      purchase_revenue: revenue,
      analytics_quality: '[]',
      source_metric_row_ids: '[]',
    });
    await db
      .insertInto('ai_referral_landing_daily')
      .values([
        landing('/docs/known', 0.5),
        landing('/refunded', -4),
        landing('/partly-refunded', -0.5),
        landing('/unpriced', null),
      ])
      .execute();
    const search = (path: string, clicks: number) => ({
      ...daily(path),
      clicks,
      impressions: 10 - clicks,
      position_weighted: 20,
      position_impressions: 10,
      source_metric_row_ids: '[]',
    });
    await db
      .insertInto('search_console_page_daily')
      .values([search('/docs/known', 2), search('/searched-only', 2), search('/unclicked', 0)])
      .execute();
    await db
      .insertInto('organic_landing_daily')
      .values({
        ...daily('/organic-only'),
        sessions: 7,
        key_events: 0,
        source_metric_row_ids: '[]',
      })
      .execute();
    const auditId = await fixtures.audit(seed);
    await db.updateTable('audits').set({ created_at: at }).where('id', '=', auditId).execute();
    await fixtures.metricSnapshot(seed, auditId, { metrics: {}, finalize: false });
    const cited = ['/docs/known', '/cited-only'].map((path) => ({
      url_hash: hash(urlOf(path)),
      canonical_url: urlOf(path),
      citation_ids: [randomUUID()],
    }));
    await db
      .updateTable('metric_snapshots')
      .set({
        owned_citation_count: cited.length,
        owned_citation_ids: JSON.stringify(cited.flatMap((page) => page.citation_ids)),
        owned_citation_pages: JSON.stringify(cited),
      })
      .where('audit_id', '=', auditId)
      .execute();
    return { workspaceId: seed.workspaceId, projectId: seed.projectId };
  }

  it.each(Object.entries(pageSorts))(
    'returns the rows, order and figures of the full read for %s with every filter',
    async (sort, column) => {
      const scope = await trafficFromEverySource();
      const window = { start_date: day, end_date: day };
      const filters = [
        {},
        { signal: 'search_clicks' },
        { signal: 'citations' },
        { signal: 'findings' },
        { signal: 'crawl', folder: '/stored' },
        { folder: '/docs/flagged' },
        { resource_class: 'feed' },
        { resource_class: 'page' },
      ];
      const sizes: number[] = [];
      for (const filter of filters) {
        const options = { ...window, ...filter, sort };
        const full = await pageDataset(db, scope, { ...options, dataset_limit: 100 }); // NOSONAR
        const walked: JoinedPage[] = [];
        for (let after: string[] | null = []; after;) {
          const { rows } = await pageDataset(db, scope, { ...options, after, limit: 2 }); // NOSONAR
          walked.push(...rows.slice(0, 2));
          const last = rows[1];
          after = rows.length > 2 && last ? [String(last[column] ?? -1), last.url_hash] : null;
        }
        expect(walked, JSON.stringify(options)).toEqual(full.rows);
        sizes.push(walked.length);
      }
      expect(sizes).toEqual([12, 2, 2, 1, 2, 1, 1, 11]);
    },
  );

  it('shows the leading pages of one moment when traffic changes during the read', async () => {
    const scope = await trafficFromEverySource();
    const requests = (path: string, count: number) =>
      db
        .updateTable('bot_activity_daily')
        .set({ requests: count })
        .where('project_id', '=', scope.projectId)
        .where('url_hash', '=', hash(urlOf(path)))
        .execute();
    await requests('/docs/known', 5);
    let changed = false;
    const refreshed = db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        const leaders = result.rows.some((row) => 'url_hash' in row && !('requests' in row));
        if (leaders && !changed) {
          changed = true;
          await requests('/docs/known', 1);
        }
        return result;
      },
    });
    const { rows } = await pageDataset(refreshed, scope, {
      start_date: day,
      end_date: day,
      sort: 'requests_desc',
      limit: 1,
    });
    expect(changed).toBe(true);
    expect(rows.map((row) => [row.canonical_url, row.requests])).toEqual([
      [urlOf('/docs/known'), 5],
      [urlOf('/crawled-only'), 4],
    ]);
  });

  it('joins the other sources for the leading pages only', async () => {
    const scope = await trafficFromEverySource();
    const { recording, statements } = recordStatements(db);
    const options = { start_date: day, end_date: day, limit: 1 };
    for (const filter of [
      { sort: 'sessions_desc' },
      { sort: 'citations_desc' },
      { sort: 'findings_desc' },
      { sort: 'requests_desc', signal: 'search_clicks' },
      { sort: 'requests_desc', resource_class: 'page' },
      { sort: 'url_asc' },
    ]) {
      statements.length = 0;
      const { rows } = await pageDataset(recording, scope, { ...options, ...filter }); // NOSONAR
      const joined = statements.filter(({ sql }) => sql.includes('joined as (select'));
      const listed = joined.map(({ parameters }) =>
        parameters.find((value) => Array.isArray(value) && value.includes(rows[0]?.url_hash)),
      );
      expect(listed, JSON.stringify(filter)).toEqual([
        expect.arrayContaining(rows.map((row) => row.url_hash)),
      ]);
      expect(rows).toHaveLength(2);
    }
  });

  it('reads the clicked search rows and the shown pages, not every row and known page', async () => {
    const scope = await trafficFromEverySource();
    await db
      .insertInto('search_console_page_daily')
      .values(
        Array.from({ length: 500 }, (_, index) => ({
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          id: randomUUID(),
          reporting_date: day,
          url_hash: hash(urlOf(`/unclicked-${index}`)),
          canonical_url: urlOf(`/unclicked-${index}`),
          formula_version: 'fixture',
          clicks: 0,
          impressions: 1,
          position_weighted: 1,
          position_impressions: 1,
          source_metric_row_ids: '[]',
        })),
      )
      .execute();
    await asOwner((owner) => sql`analyze search_console_page_daily`.execute(owner));
    const { recording, statements } = recordStatements(db);
    const options = { start_date: day, end_date: day, sort: 'clicks_desc', limit: 1 };
    const page = await pagesRead(recording, scope, options);
    expect(page.items.map((row) => row.search_clicks.value)).toEqual([2]);
    expect(page.observed_crawl_coverage.known_pages).toBe(4);
    const scans = await indexedScans(db, statements);
    const daily = scans.filter(({ relation }) => /_page_daily|organic_landing/u.test(relation));
    expect(new Set(daily.map(({ relation }) => relation))).toEqual(
      new Set(['search_console_page_daily', 'organic_landing_daily']),
    );
    expect(Math.max(...daily.map(({ rows, discarded }) => rows + discarded))).toBeLessThan(10);
    const inventory = scans.filter(({ relation }) => relation === 'site_urls');
    expect(Math.max(...inventory.map(({ rows }) => rows))).toBeLessThan(4);
  });
});
