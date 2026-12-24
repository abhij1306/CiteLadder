import { sql } from 'kysely';
import { getDomain } from 'tldts';

import { policy } from '../config.ts';
import { compareText, scalarText } from '../text-order.ts';
import {
  matchesAsFilter,
  matchesUnseen,
  readWithoutRowLoops,
  type Database,
} from '../db/database.ts';
import { record } from '../db/json.ts';
import { chunksOf } from '../lists.ts';
import { rowsWithFacts } from './facts-sql.ts';
import { deactivateSystemMemberships } from './frontier.ts';
import { syncIssueCurrency } from './issue-currency.ts';
import type { Crawl } from './site-task.ts';
import { inScope } from './url-admission.ts';
import { canonicalIdentity, rootUrlHash } from './url-identity.ts';

function targetHash(crawl: Crawl, hash: string, declared: string, base: string) {
  if (!declared.trim()) return '';
  const configured = record(crawl.configuration).root_registrable_domain;
  let root = typeof configured === 'string' ? configured : '';
  let target: { url: string; hash: string };
  try {
    root ||= getDomain(new URL(crawl.root_url).hostname) ?? '';
    target = canonicalIdentity(declared.trim(), base);
  } catch {
    return '';
  }
  if (
    target.hash === hash ||
    hash === rootUrlHash(crawl.root_url) ||
    !root ||
    !inScope(target.url, root)
  )
    return '';
  return target.hash;
}

export async function markDuplicates(trx: Database, crawl: Crawl, hashes: string[]) {
  const size = policy.site_health.crawl.finalize.read_pages;
  for (const batch of chunksOf(hashes, size)) await markBatch(trx, crawl, batch); // NOSONAR
}

async function markBatch(trx: Database, crawl: Crawl, hashes: string[]) {
  const urls = await trx
    .updateTable('site_urls')
    .set({
      corpus_disposition: 'exclude',
      disposition_reason: policy.site_health.crawl.exclusions.duplicate,
      disposition_version: policy.site_health.crawl.disposition_version,
    })
    .where('workspace_id', '=', crawl.workspace_id)
    .where('project_id', '=', crawl.project_id)
    .where('url_hash', '=', sql<string>`any(${hashes}::text[])`)
    .returning('id')
    .execute();
  if (!urls.length) return;
  const ids = urls.map((url) => url.id);
  await deactivateSystemMemberships(trx, crawl, ids);
  const retired = await trx
    .updateTable('site_page_analyses')
    .set({ is_current: false })
    .where(matchesAsFilter('workspace_id', crawl.workspace_id))
    .where(matchesAsFilter('project_id', crawl.project_id))
    .where(matchesUnseen('crawl_id', crawl.id))
    .where('site_url_id', '=', sql<string>`any(${ids}::uuid[])`)
    .where('is_current', '=', true)
    .returning(['id', 'supersedes_analysis_id'])
    .execute();
  await syncIssueCurrency(
    trx,
    crawl,
    retired.map((row) => row.supersedes_analysis_id ?? row.id),
  );
}

function observedUrls(db: Database, crawl: Crawl) {
  return db
    .selectFrom('site_urls as u')
    .innerJoin('site_url_observations as o', (join) =>
      join
        .onRef('o.site_url_id', '=', 'u.id')
        .onRef('o.workspace_id', '=', 'u.workspace_id')
        .onRef('o.project_id', '=', 'u.project_id')
        .on('o.crawl_id', '=', crawl.id),
    )
    .innerJoin('monitored_site_urls as m', (join) =>
      join
        .onRef('m.site_url_id', '=', 'u.id')
        .onRef('m.workspace_id', '=', 'u.workspace_id')
        .onRef('m.project_id', '=', 'u.project_id'),
    )
    .select(['u.url_hash', 'm.active'])
    .distinct()
    .where('u.workspace_id', '=', crawl.workspace_id)
    .where('u.project_id', '=', crawl.project_id)
    .execute();
}

function fetchedArtifacts(db: Database, crawl: Crawl) {
  return db
    .selectFrom('site_crawl_tasks as t')
    .innerJoin('site_fetch_artifacts as a', (join) =>
      join
        .onRef('a.task_id', '=', 't.id')
        .onRef('a.workspace_id', '=', 't.workspace_id')
        .onRef('a.crawl_id', '=', 't.crawl_id'),
    )
    .select(['t.url_hash', 'a.id as artifact_id', 'a.final_url'])
    .where('t.workspace_id', '=', crawl.workspace_id)
    .where('t.crawl_id', '=', crawl.id)
    .orderBy('a.fetched_at')
    .orderBy('a.id')
    .execute();
}

export async function duplicateAliases(db: Database, crawl: Crawl) {
  const rows = await readWithoutRowLoops(db, (trx) => observedUrls(trx, crawl));
  const admitted = new Set(rows.map((row) => row.url_hash));
  const active = new Set(rows.filter((row) => row.active).map((row) => row.url_hash));
  const protectedHashes = new Set([rootUrlHash(crawl.root_url)]);
  const artifacts = await readWithoutRowLoops(db, (trx) => fetchedArtifacts(trx, crawl));
  const latest = new Map(
    artifacts.filter((row) => admitted.has(row.url_hash)).map((row) => [row.url_hash, row]),
  );
  const edges = new Map<string, string>();
  const read = rowsWithFacts(db, {
    workspaceId: crawl.workspace_id,
    rows: [...latest.values()],
    build: (facts) => sql`${facts} -> 'canonical_url'`,
  });
  for await (const { row, facts: canonical } of read) {
    const target = targetHash(crawl, row.url_hash, scalarText(canonical), row.final_url);
    if (admitted.has(target)) edges.set(row.url_hash, target);
  }
  return resolveDuplicateAliases({ edges, known: new Set(latest.keys()), active, protectedHashes });
}

export type AliasGraph = {
  edges: Map<string, string>;
  known: Set<string>;
  active: Set<string>;
  protectedHashes: Set<string>;
};

function cycleRepresentative(graph: AliasGraph, cycle: string[]) {
  return cycle.toSorted(compareText).find((hash) => graph.active.has(hash)) ?? '';
}

function representatives(graph: AliasGraph) {
  const settled = new Map<string, string>();
  const chainEnd = (current: string, positions: ReadonlyMap<string, number>) => {
    if (graph.protectedHashes.has(current)) return current;
    const start = positions.get(current);
    if (start !== undefined) return cycleRepresentative(graph, [...positions.keys()].slice(start));
    if (!graph.known.has(current)) return '';
    return settled.get(current) ?? null;
  };
  return (source: string) => {
    const positions = new Map<string, number>();
    let current = source;
    let end = chainEnd(current, positions);
    while (end === null) {
      positions.set(current, positions.size);
      const next = graph.edges.get(current);
      if (next) end = chainEnd(next, positions);
      else end = graph.active.has(current) ? current : '';
      current = next ?? current;
    }
    for (const hash of positions.keys()) settled.set(hash, end);
    return end;
  };
}

export function resolveDuplicateAliases(graph: AliasGraph) {
  const resolved = new Map<string, string>();
  const representative = representatives(graph);
  for (const source of [...graph.active].sort(compareText)) {
    if (graph.protectedHashes.has(source)) continue;
    const target = representative(source);
    if (target !== source && graph.active.has(target)) resolved.set(source, target);
  }
  return [...resolved].filter(([, target]) => !resolved.has(target)).map(([source]) => source);
}
