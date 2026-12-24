import { TERMINAL_CRAWL_STATUSES } from '@citeladder/contracts/site-health';
import { sql } from 'kysely';

import type { Database } from '../db/database.ts';
import { deleteListedUrls } from './admission-writes.ts';
import { recordUrlListRemoval } from './crawl-assessment.ts';
import type { SiteWorkerSettings } from './runtime.ts';
import { REMOVAL, URL_LIST_REMOVAL } from './url-list.ts';

type PruneSettings = SiteWorkerSettings['urlListPrune'];
type Target = {
  id: string;
  workspace_id: string;
  state: string | null;
  after: string | null;
  newer: [string, ...string[]];
};
type PruneOptions = {
  settings: PruneSettings;
  workspaceId?: string;
  canContinue?: () => boolean;
};

const siteCrawl = (alias: string) =>
  sql`not coalesce(${sql.ref(alias)}.configuration->>'page_rerun' = 'true', false)`;

const REPLACES = sql`(n.status in ('completed', 'partially_completed')
  and n.discovery_status = 'completed' and not n.sample_mode and ${siteCrawl('n')}
  and n.discovered_url_count > 0
  and (n.site_facts->>'complete_list' in ('sitemap', 'address_limit')
    or (n.site_facts->>'complete_list' = 'map'
      and jsonb_typeof(c.site_facts->'url_map') = 'object'
      and c.site_facts->'sitemap'->>'discovered_count' = '0')))`;

async function lockTarget(trx: Database, { settings, workspaceId }: PruneOptions) {
  const { rows } = await sql<Target>`
    select c.id, c.workspace_id,
      c.site_facts->${URL_LIST_REMOVAL}::text->>'state' as state,
      c.site_facts->${URL_LIST_REMOVAL}::text->>'after' as after,
      newer.ids as newer
    from site_crawls c
    join projects p on p.id = c.project_id and p.workspace_id = c.workspace_id
    cross join lateral (
      select array_agg(n.id order by n.created_at desc, n.id desc) as ids,
        max(n.created_at) as latest
      from site_crawls n
      where n.workspace_id = c.workspace_id and n.project_id = c.project_id
        and (n.created_at, n.id) > (c.created_at, c.id)
        and n.completed_at <= now() - make_interval(secs => ${settings.graceSeconds})
        and ${REPLACES}) newer
    where newer.ids is not null and p.deletion_requested_at is null
      and c.status = any(${[...TERMINAL_CRAWL_STATUSES]}::text[]) and ${siteCrawl('c')}
      and jsonb_typeof(c.site_facts) = 'object'
      and coalesce(c.site_facts->${URL_LIST_REMOVAL}::text->>'state', ${REMOVAL.scanning})
        in (${REMOVAL.scanning}, ${REMOVAL.removing})
      ${workspaceId ? sql`and c.workspace_id = ${workspaceId}::uuid` : sql``}
      and (c.status <> 'cancelled'
        or coalesce(c.completed_at, c.updated_at)
          <= now() - make_interval(secs => ${settings.cancelledWindowSeconds})
        or exists (
          select 1 from site_health_snapshots s
          where s.workspace_id = c.workspace_id and s.crawl_id = c.id))
      and not exists (
        select 1 from site_crawl_tasks t
        where t.workspace_id = c.workspace_id and t.crawl_id = c.id
          and t.status not in ('cancelled', 'failed', 'succeeded'))
      and not exists (
        select 1 from site_crawls a
        where a.workspace_id = c.workspace_id and a.project_id = c.project_id
          and a.created_at <= newer.latest
          and a.status <> all(${[...TERMINAL_CRAWL_STATUSES]}::text[]))
    order by c.created_at, c.id
    limit 1
    for no key update of c skip locked
    for key share of p skip locked`.execute(trx);
  return rows[0];
}

function pruneBatch(db: Database, options: PruneOptions, deadline: number) {
  const { batch } = options.settings;
  return db.transaction().execute(async (trx) => {
    const withinBudget = () => {
      const left = Math.max(1, Math.ceil(deadline - performance.now()));
      return sql`select set_config('statement_timeout', ${String(left)}, true)`.execute(trx);
    };
    await withinBudget();
    const target = await lockTarget(trx, options);
    if (!target) return null;
    await withinBudget();
    const { scanned, last, removed } = await deleteListedUrls(trx, target, batch);
    const any = target.state === REMOVAL.removing || removed > 0;
    const [supersededBy] = target.newer;
    if (scanned < batch)
      await recordUrlListRemoval(trx, target, {
        state: any ? REMOVAL.removed : REMOVAL.unchanged,
        after: null,
        supersededBy,
      });
    else
      await recordUrlListRemoval(trx, target, {
        state: any ? REMOVAL.removing : REMOVAL.scanning,
        after: last,
        supersededBy,
      });
    return removed;
  });
}

export async function pruneSupersededUrlLists(db: Database, options: PruneOptions) {
  const { batches, budgetSeconds } = options.settings;
  const deadline = performance.now() + budgetSeconds * 1000;
  let removed = 0;
  for (let step = 0; step < batches && performance.now() < deadline; step++) {
    if (options.canContinue?.() === false) break;
    const batch = await pruneBatch(db, options, deadline); // NOSONAR
    if (batch === null) return { removed, pending: false };
    removed += batch;
  }
  return { removed, pending: true };
}
