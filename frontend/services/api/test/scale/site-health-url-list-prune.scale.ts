import { sql } from 'kysely';
import { afterAll, expect, it } from 'vitest';

import { listedUrlDeletion } from '../../src/site-health/admission-writes.ts';
import { SiteFixtures, type SiteSeed } from '../site-health-fixtures.ts';
import { crawlAt } from '../site-health-url-list-support.ts';
import { asOwner, testConfig, testDatabase } from '../support.ts';

const URLS = 100_000;
const CRAWLS = 4;
const BATCH = 1000;
const EMPTIED_ROWS = 2000;
const db = testDatabase(testConfig({ DB_STATEMENT_TIMEOUT_MS: '300000' }));
const fixtures = new SiteFixtures(db);
let seeded: string | undefined;
afterAll(async () => {
  try {
    if (seeded) {
      await sql`delete from site_sitemap_entries where project_id = ${seeded}::uuid`.execute(db);
      await sql`delete from site_url_observations where project_id = ${seeded}::uuid`.execute(db);
      await asOwner((owner) =>
        sql`vacuum (analyze) site_sitemap_entries, site_url_observations`.execute(owner),
      );
    }
    await fixtures.cleanup();
  } finally {
    await db.destroy();
  }
});

async function insertRows(seed: SiteSeed, crawls: string[], urls: number) {
  await sql`
    insert into site_url_observations (id, workspace_id, project_id, crawl_id, site_url_id,
      source_kind, value_kind, value_priority, observed_url, final_url, content_type, title,
      created_at)
    select gen_random_uuid(), u.workspace_id, u.project_id, c, u.id, 'sitemap', 'product', 0,
      u.normalized_url, u.normalized_url, '', '', now()
    from unnest(${crawls}::uuid[]) c cross join (
      select * from site_urls where project_id = ${seed.projectId}::uuid
        and disposition_version = 'fixture' limit ${urls}::int) u`.execute(db);
  await sql`
    insert into site_sitemap_entries (id, workspace_id, project_id, crawl_id, site_url_id,
      listed_url, created_at)
    select gen_random_uuid(), o.workspace_id, o.project_id, o.crawl_id, o.site_url_id,
      o.observed_url, now()
    from site_url_observations o where o.project_id = ${seed.projectId}::uuid`.execute(db);
}

async function leaveEmptiedStatistics(seed: SiteSeed, crawls: string[]) {
  await insertRows(seed, crawls, EMPTIED_ROWS);
  await sql`delete from site_sitemap_entries where project_id = ${seed.projectId}::uuid`.execute(
    db,
  );
  await sql`delete from site_url_observations where project_id = ${seed.projectId}::uuid`.execute(
    db,
  );
  await asOwner((owner) =>
    sql`vacuum (truncate false, analyze) site_sitemap_entries, site_url_observations`.execute(
      owner,
    ),
  );
}

function rowsDiscarded(plan: string) {
  return Math.max(
    0,
    ...[...plan.matchAll(/Rows Removed by Filter: (\d+)/gu)].map((match) => Number(match[1])),
  );
}

it('deletes a batch without reading the rest of 400,000 stored rows', async () => {
  const seed = await fixtures.crawl();
  seeded = seed.projectId;
  const ids: string[] = [];
  for (let index = 0; index < CRAWLS; index++)
    ids.push(await fixtures.sibling(seed, crawlAt(40 - index))); // NOSONAR
  await sql`
    insert into site_urls (id, workspace_id, project_id, url_hash, normalized_url, display_url, host,
      item_kind, corpus_disposition, disposition_reason, disposition_version, first_seen_at,
      last_seen_at, latest_content_type, latest_source_kind, latest_title)
    select gen_random_uuid(), ${seed.workspaceId}::uuid, ${seed.projectId}::uuid,
      encode(sha256(g::text::bytea), 'hex'), 'https://example.test/' || g,
      'https://example.test/' || g, 'example.test', 'page', 'eligible', '', 'fixture', now(), now(),
      '', 'sitemap', ''
    from generate_series(1, ${URLS}::int) g`.execute(db);
  await leaveEmptiedStatistics(seed, ids);
  await insertRows(seed, ids, URLS);

  const [target, ...newer] = ids;
  const deletion = listedUrlDeletion(
    { id: target!, workspace_id: seed.workspaceId, after: null, newer },
    BATCH,
  );
  for (const statistics of ['emptied', 'fresh']) {
    if (statistics === 'fresh')
      await asOwner((owner) =>
        sql`analyze site_urls, site_url_observations, site_sitemap_entries`.execute(owner),
      ); // NOSONAR
    const plan = await db
      .transaction()
      .execute((trx) =>
        sql<{ 'QUERY PLAN': string }>`explain (analyze, buffers) ${deletion}`.execute(trx),
      ); // NOSONAR
    const text = plan.rows.map((row) => row['QUERY PLAN']).join('\n');
    process.stdout.write(`PRUNE PLAN (${statistics} statistics)\n${text}\n`);
    expect(text).not.toMatch(/Seq Scan on site_(?:url_observations|sitemap_entries)/u);
    expect(rowsDiscarded(text)).toBeLessThan(2 * CRAWLS * BATCH);
  }
  const left = await sql<{ rows: number }>`select count(*)::int as rows from site_url_observations
    where crawl_id = ${target}::uuid`.execute(db);
  expect(left.rows[0]?.rows).toBe(URLS - 2 * BATCH);
});
