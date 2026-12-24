/**
 * The project's tracked pages (SH-B6): the pages every full crawl audits. The
 * system picks them in one stable order (the root first, then value tiers,
 * then the URL's identity hash) and never re-picks them; the person cannot
 * change them. While the set is below the crawl's target, a full crawl fills
 * it from the sitemap, or from the pages its HTML walk fetched when the site
 * has no sitemap. The monitored-URL limit is a window over the fill order:
 * lowering it keeps the first N, raising it extends the set in place
 * (`fitTrackedSet`). Memberships are written by `admission-writes.ts`.
 */
import { sql } from 'kysely';
import { policy } from '../config.ts';
import { forEachYielding } from '../event-loop.ts';
import type { Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import { compareText } from '../text-order.ts';
import { joinTrackedSet, upsertSiteUrls } from './admission-writes.ts';
import type { Candidate } from './frontier.ts';
import { mergeCrawlConfiguration, type Crawl } from './site-task.ts';
import { hostTwin, hostTwinHash } from './url-identity.ts';

export const trackedOrder = (a: Pick<Candidate, 'priority' | 'hash'>, b: typeof a) =>
  b.priority - a.priority || compareText(a.hash, b.hash);

const twinOf = (item: Candidate) => hostTwinHash(item.url);

export function orderedUnique(candidates: Candidate[], twinHash = twinOf) {
  const unique = new Map<string, Candidate>();
  for (const item of candidates.toSorted(trackedOrder)) {
    const twin = twinHash(item);
    if (!unique.has(item.hash) && !(twin && unique.has(twin))) unique.set(item.hash, item);
  }
  return [...unique.values()];
}

const KINDS = policy.site_health.crawl.page_kinds;
const SHARE_BY_KIND = new Map(
  Object.entries(KINDS).map(([kind, row]) => [kind, row.tracked_share]),
);
const shareOf = (kind: string) => SHARE_BY_KIND.get(kind) ?? KINDS.other.tracked_share;

type Lane = { head: Candidate; rest: Iterator<Candidate>; share: number; taken: number };
const due = (lane: Lane) => (lane.taken + 1) / lane.share;

export async function listedFillOrder(candidates: Candidate[], signal: AbortSignal) {
  const hosts = new Set<string>();
  const readHost = (item: Candidate) => {
    hosts.add(new URL(item.url).hostname);
  };
  await forEachYielding(candidates, readHost, signal);
  const twins = new Map<string, string | null>();
  const readTwin = (item: Candidate) => {
    if (hosts.has(hostTwin(new URL(item.url).hostname))) twins.set(item.hash, twinOf(item));
  };
  if ([...hosts].some((host) => hosts.has(hostTwin(host))))
    await forEachYielding(candidates, readTwin, signal);
  return trackedFillOrder(candidates, (item) => twins.get(item.hash) ?? null);
}

function trackedFillOrder(candidates: Candidate[], twinHash = twinOf) {
  const eligible = orderedUnique(candidates, twinHash).filter(
    (item) => item.disposition === 'analyze',
  );
  const lanes: Lane[] = [...Map.groupBy(eligible, (item) => item.valueKind)].flatMap(
    ([kind, items]) => {
      const rest = items.values();
      const first = rest.next();
      return first.done ? [] : [{ head: first.value, rest, share: shareOf(kind), taken: 0 }];
    },
  );
  const order: Candidate[] = [];
  while (lanes[0]) {
    const lane = lanes.reduce((best, item) => (due(item) < due(best) ? item : best), lanes[0]);
    order.push(lane.head);
    lane.taken += 1;
    const next = lane.rest.next();
    if (next.done) lanes.splice(lanes.indexOf(lane), 1);
    else lane.head = next.value;
  }
  return order;
}

export async function lockTrackedSet(db: Database, workspaceId: string, projectId: string) {
  await db
    .selectFrom('monitored_site_urls')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('project_id', '=', projectId)
    .orderBy('id')
    .forUpdate()
    .execute();
}

/** How many pages this crawl may track and audit: its monitored-URL limit. */
function trackedTarget(crawl: Crawl) {
  return (
    Number(record(crawl.configuration)[policy.site_health.crawl.automatic_monitor_limit_key]) || 0
  );
}

export const limitedByAllowance = (crawl: Pick<Crawl, 'configuration'>) =>
  record(crawl.configuration).allowance_page_limit !== undefined;

function awaitsAllowanceNote(crawl: Pick<Crawl, 'configuration'>) {
  const { allowance_left_out: leftOut, allowance_reached: reached } = record(crawl.configuration);
  return limitedByAllowance(crawl) && leftOut === undefined && reached !== true;
}

export async function trackingEnded(trx: Database, crawl: Crawl) {
  return !awaitsAllowanceNote(crawl) && (await trackedRoom(trx, crawl)) <= 0;
}

async function trackedPages(trx: Database, crawl: Crawl, hashes: string[]) {
  const active = await trx
    .selectFrom('monitored_site_urls')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('workspace_id', '=', crawl.workspace_id)
    .where('project_id', '=', crawl.project_id)
    .where('fill_order', 'is not', null)
    .where('active', '=', true)
    .executeTakeFirstOrThrow();
  if (!hashes.length) return { hashes: new Set<string>(), active: Number(active.count) };
  const rows = await trx
    .selectFrom('site_urls as u')
    .select('u.url_hash')
    .where('u.workspace_id', '=', crawl.workspace_id)
    .where('u.project_id', '=', crawl.project_id)
    .where('u.url_hash', '=', sql<string>`any(${hashes}::text[])`)
    .where(
      sql<boolean>`exists (select 1 from monitored_site_urls m
        where m.project_id = u.project_id and m.site_url_id = u.id
          and m.workspace_id = u.workspace_id and m.fill_order is not null)`,
    )
    .execute();
  return { hashes: new Set(rows.map((row) => row.url_hash)), active: Number(active.count) };
}

export function fillTrackedSet(trx: Database, crawl: Crawl, candidates: Candidate[]) {
  return joinInFillOrder(trx, crawl, trackedFillOrder(candidates));
}

export async function joinInFillOrder(trx: Database, crawl: Crawl, ordered: Candidate[]) {
  const tracked = await trackedPages(
    trx,
    crawl,
    ordered.map((item) => item.hash),
  );
  const room = Math.max(0, trackedTarget(crawl) - tracked.active);
  const untracked = ordered.filter((item) => !tracked.hashes.has(item.hash));
  const planRoom = Number(record(crawl.configuration).monitored_url_limit) - tracked.active;
  if (awaitsAllowanceNote(crawl) && Math.min(untracked.length, planRoom) > room)
    await mergeCrawlConfiguration(trx, crawl, { allowance_reached: true });
  const picked = untracked.slice(0, room);
  if (!picked.length) return [];
  const ids = await upsertSiteUrls(trx, crawl, picked);
  const joined = new Set(
    await joinTrackedSet(
      trx,
      crawl,
      picked.map((item) => ids.get(item.hash)!),
    ),
  );
  return picked.flatMap((item) => {
    const siteUrlId = ids.get(item.hash)!;
    return joined.has(siteUrlId) ? [{ item, siteUrlId }] : [];
  });
}

async function trackedRoom(trx: Database, crawl: Crawl) {
  return trackedTarget(crawl) - (await trackedPages(trx, crawl, [])).active;
}
