import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { readFactsOnce } from './facts-sql.ts';
import type { Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import { policy } from '../config.ts';
import type { SiteTask } from '../queue/task-queue.ts';
import { computeOffThread } from '../workers/compute-thread.ts';
import { enqueueCrawlTasks } from './admission-writes.ts';
import { LinkCompactor, type CompactLinks } from './link-compact.ts';
import { decodedLinkMetrics, encodedLinkMetrics } from './link-graph.ts';
import {
  heldBySlot,
  loadScope,
  runInTransaction,
  type Crawl,
  type SiteTaskContext,
} from './site-task.ts';

const currentAnalyses = (db: Database, crawl: Crawl) =>
  db
    .selectFrom('site_page_analyses as analysis')
    .where('analysis.workspace_id', '=', crawl.workspace_id)
    .where('analysis.project_id', '=', crawl.project_id)
    .where('analysis.crawl_id', '=', crawl.id)
    .where('analysis.status', '=', 'completed')
    .where('analysis.is_current', '=', true)
    .where('analysis.analyzer_version', '=', crawl.analyzer_version);

const linkFacts = readFactsOnce(
  'artifact.normalized_facts',
  (facts) => sql`jsonb_strip_nulls(jsonb_build_object(
    'links', jsonb_build_object(
      'anchors', ${facts}->'links'->'anchors',
      'unrendered_anchors', ${facts}->'links'->'unrendered_anchors'),
    'robots', jsonb_build_object('nofollow', ${facts}->'robots'->'nofollow'),
    'title', ${facts}->'title',
    'headings', jsonb_build_object('h1_texts', ${facts}->'headings'->'h1_texts')))`,
);

async function linkPages(db: Database, crawl: Crawl): Promise<CompactLinks & { links: number }> {
  const observations = await db
    .selectFrom('site_url_observations')
    .select(['site_url_id', 'observed_url', 'final_url'])
    .where('workspace_id', '=', crawl.workspace_id)
    .where('project_id', '=', crawl.project_id)
    .where('crawl_id', '=', crawl.id)
    .where('site_url_id', 'in', currentAnalyses(db, crawl).select('analysis.site_url_id'))
    .execute();
  const aliases = new Map<string, Set<string>>();
  for (const row of observations) {
    const values = aliases.get(row.site_url_id) ?? new Set<string>();
    for (const url of [row.observed_url, row.final_url]) if (url) values.add(url);
    aliases.set(row.site_url_id, values);
  }
  const compactor = new LinkCompactor();
  let after: string | null = null;
  for (;;) {
    const rows = await pageBatch(db, crawl, after); // NOSONAR
    for (const row of rows)
      compactor.add({
        id: row.id,
        url: row.normalized_url,
        finalUrl: row.final_url || row.normalized_url,
        artifactId: row.artifactId,
        facts: record(row.facts),
        aliases: [...(aliases.get(row.id) ?? [])],
      });
    const last = rows.at(-1);
    if (!last || rows.length < policy.site_health.link_metrics.read_batch_pages) break;
    after = last.id;
  }
  return { ...compactor.result(), links: compactor.links };
}
function pageBatch(db: Database, crawl: Crawl, after: string | null) {
  return currentAnalyses(db, crawl)
    .innerJoin('site_urls as url', 'url.id', 'analysis.site_url_id')
    .innerJoin('site_fetch_artifacts as artifact', 'artifact.id', 'analysis.artifact_id')
    .select([
      'url.id',
      'url.normalized_url',
      'artifact.id as artifactId',
      'artifact.final_url',
      linkFacts.as('facts'),
    ])
    .where('url.workspace_id', '=', crawl.workspace_id)
    .where('url.project_id', '=', crawl.project_id)
    .where('artifact.workspace_id', '=', crawl.workspace_id)
    .where('artifact.crawl_id', '=', crawl.id)
    .where('artifact.extractor_version', '=', crawl.extractor_version)
    .$if(after !== null, (query) => query.where('url.id', '>', after ?? ''))
    .orderBy('url.id')
    .limit(policy.site_health.link_metrics.read_batch_pages)
    .execute();
}
async function enqueueArchitecture(db: Database, crawl: Crawl) {
  const versions = policy.site_health.versions;
  const version = [
    crawl.extractor_version || versions.extractor,
    crawl.analyzer_version || versions.analyzer,
    crawl.rule_catalog_version || versions.rules,
    versions.architecture,
    versions.archetype,
  ].join(':');
  await enqueueCrawlTasks(
    db,
    crawl,
    [
      {
        kind: 'architecture',
        url: crawl.root_url,
        hash: createHash('sha256').update(`architecture:${crawl.id}:${version}`).digest('hex'),
      },
    ],
    'once',
  );
}
function* batches<T>(rows: Iterable<T>, size: (row: T) => number) {
  const { insert_batch_bytes: maxBytes, insert_batch_rows: maxRows } =
    policy.site_health.link_metrics;
  let current: T[] = [];
  let bytes = 0;
  for (const row of rows) {
    const next = size(row);
    if (current.length && (bytes + next > maxBytes || current.length >= maxRows)) {
      yield current;
      current = [];
      bytes = 0;
    }
    current.push(row);
    bytes += next;
  }
  if (current.length) yield current;
}
function* storedRows(crawl: Crawl, encoded: Uint8Array) {
  for (const metric of decodedLinkMetrics(encoded))
    yield {
      ...metric,
      id: randomUUID(),
      workspace_id: crawl.workspace_id,
      project_id: crawl.project_id,
      crawl_id: crawl.id,
      extractor_version: crawl.extractor_version,
      formula_version: policy.site_health.link_metrics.formula_version,
      created_at: new Date(),
    };
}
async function persistLinkMetrics(db: Database, crawl: Crawl, encoded: Uint8Array) {
  const rows = storedRows(crawl, encoded);
  const size = (row: ReturnType<typeof storedRows> extends Iterable<infer T> ? T : never) =>
    row.anchor_diagnostics.length +
    row.top_inbound.length +
    row.top_outbound.length +
    row.source_artifact_ids.length * 40;
  let inserted = 0;
  for (const batch of batches(rows, size)) {
    const written = await db
      .insertInto('site_page_link_metrics')
      .values(batch)
      .onConflict((conflict) => conflict.constraint('uq_site_page_link_metric').doNothing())
      .returning('id')
      .execute();
    inserted += written.length;
  }
  await enqueueArchitecture(db, crawl);
  return inserted;
}
export async function runLinkMetrics(ctx: SiteTaskContext, claimed: SiteTask) {
  ctx.signal.throwIfAborted();
  const scope = await loadScope(ctx.db, claimed);
  if (!scope || !heldBySlot(scope.task, claimed, ctx.owner)) return;
  const { links: count, ...links } = await linkPages(ctx.db, scope.crawl);
  const homeUrl = scope.crawl.root_url;
  const { memoryMb, offThreadAnchors } = ctx.settings.linkMetrics;
  const encoded =
    count < offThreadAnchors
      ? encodedLinkMetrics(links, homeUrl)
      : await computeOffThread<Uint8Array>(
          new URL('./link-metrics-thread.ts', import.meta.url),
          { links, homeUrl },
          { memoryMb, signal: ctx.signal },
        );
  await runInTransaction(ctx, claimed, (trx, crawl) => persistLinkMetrics(trx, crawl, encoded));
}
