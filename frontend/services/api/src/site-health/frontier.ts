import type { Selectable } from 'kysely';

import { policy } from '../config.ts';
import { resolveSettingSpec, type SettingSource } from '../config/settings.ts';
import type { Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import type { WorkspaceSiteHealthRuntime } from '../generated/db-schema.ts';
import { classifyUrlAdmission, hardExcluded, type Admission, type Scope } from './url-admission.ts';
import { canonicalIdentity, hostTwinHash } from './url-identity.ts';
import type { Crawl } from './site-task.ts';
import { taskOutcome } from './task-outcome.ts';
import { orderedUnique } from './tracked-set.ts';
import {
  activateMemberships,
  candidateObservation,
  enqueueCrawlTasks,
  insertObservations,
  readAdmissionState,
  upsertSiteUrls,
  type AdmissionState,
  type CrawlTaskSeed,
} from './admission-writes.ts';

const crawlPolicy = policy.site_health.crawl;
type Runtime = Selectable<WorkspaceSiteHealthRuntime>;

function frontierSettings(env: SettingSource = process.env) {
  const spec = policy.site_health.settings;
  const number = (name: keyof typeof spec) => Number(resolveSettingSpec(spec[name], env));
  return {
    batch: Math.max(1, number('admission_batch_size')),
    automaticPageLimit: number('automatic_page_limit'),
    sampleCap: number('sample_discovery_url_cap'),
  };
}
type Settings = ReturnType<typeof frontierSettings>;

export type Candidate = {
  url: string;
  hash: string;
  sourceKind: 'root' | 'sitemap' | 'map';
  priority: number;
  valueKind: string;
  disposition: Admission['disposition'];
  dispositionReason: string;
  itemKind: string;
};

export function candidate(
  admission: Admission,
  fields: Pick<Candidate, 'url' | 'hash' | 'sourceKind'>,
): Candidate {
  return {
    ...fields,
    priority: admission.priority,
    valueKind: admission.valueKind,
    disposition: admission.disposition,
    dispositionReason: admission.dispositionReason,
    itemKind: admission.itemKind,
  };
}

export function crawlScope(crawl: Crawl): Scope {
  const config = record(crawl.configuration);
  return {
    domain:
      typeof config.root_registrable_domain === 'string' ? config.root_registrable_domain : '',
  };
}

export function crawlAdmit(crawl: Crawl): (hop: URL) => boolean {
  const scope = crawlScope(crawl);
  if (!scope.domain) return (hop) => !hardExcluded(hop);
  return (hop) => classifyUrlAdmission(hop.href, scope).accepted;
}

const requestedTarget = (crawl: Crawl, settings: Settings) =>
  crawl.discovery_requested_count ||
  Number(record(crawl.configuration).requested_page_limit) ||
  settings.automaticPageLimit;

export function lockRuntime(trx: Database, workspaceId: string) {
  return trx
    .selectFrom('workspace_site_health_runtime')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .forUpdate()
    .executeTakeFirst();
}

export async function addAutomaticRoot(trx: Database, crawl: Crawl, runtime: Runtime) {
  const remaining = await automaticRemaining(trx, crawl, runtime);
  if (remaining === null || remaining <= 0) return;
  const decision = classifyUrlAdmission(crawl.root_url, crawlScope(crawl));
  if (!decision.accepted || !decision.url) return;
  const item = candidate(decision, {
    url: decision.url,
    hash: decision.hash,
    sourceKind: 'root',
  });
  const siteUrlId = (await upsertSiteUrls(trx, crawl, [item])).get(item.hash)!;
  await activateMemberships(trx, crawl, [siteUrlId], 'bootstrap');
  await insertObservations(trx, crawl, [candidateObservation(siteUrlId, item, null)]);
  await enqueueCrawlTasks(trx, crawl, [analyzeSeed(siteUrlId, item)], 'admit');
}

export function analyzeSeed(
  siteUrlId: string,
  page: Pick<Candidate, 'url' | 'hash' | 'priority'>,
): CrawlTaskSeed {
  return {
    kind: 'analyze',
    siteUrlId,
    url: page.url,
    hash: page.hash,
    priority: page.priority + crawlPolicy.analyze_priority_boost,
  };
}

async function sampleRemaining(trx: Database, crawl: Crawl, runtime: Runtime | undefined) {
  const used = await trx
    .selectFrom('monitored_site_urls')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('workspace_id', '=', crawl.workspace_id)
    .where('active', '=', true)
    .where('selection_source', '=', 'free_sample')
    .executeTakeFirstOrThrow();
  return Math.max(0, (runtime?.sample_url_limit ?? 0) - Number(used.count));
}

async function automaticRemaining(trx: Database, crawl: Crawl, runtime: Runtime | undefined) {
  if (!crawl.sample_mode) return null;
  const requested =
    Number(record(crawl.configuration)[crawlPolicy.automatic_monitor_limit_key]) || 0;
  if (requested <= 0) return sampleRemaining(trx, crawl, runtime);
  if (!runtime) return 0;
  const limit = runtime.sample_url_limit;
  const active = await trx
    .selectFrom('monitored_site_urls')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('workspace_id', '=', crawl.workspace_id)
    .where('active', '=', true)
    .executeTakeFirstOrThrow();
  const used = await trx
    .selectFrom('site_url_observations as o')
    .innerJoin('monitored_site_urls as m', (join) =>
      join
        .onRef('m.site_url_id', '=', 'o.site_url_id')
        .onRef('m.workspace_id', '=', 'o.workspace_id'),
    )
    .select((eb) => eb.fn.count<string>('o.site_url_id').distinct().as('count'))
    .where('o.crawl_id', '=', crawl.id)
    .where('o.workspace_id', '=', crawl.workspace_id)
    .where('m.project_id', '=', crawl.project_id)
    .where('m.active', '=', true)
    .executeTakeFirstOrThrow();
  return Math.max(0, Math.min(requested - Number(used.count), limit - Number(active.count)));
}

type Planned = { item: Candidate; selected: boolean };

function planAdmission(
  crawl: Crawl,
  batch: Candidate[],
  known: AdmissionState,
  options: { ceiling: number; remaining: number | null },
) {
  const hashOf = new Map([...known.siteUrlIds].map(([hash, id]) => [id, hash]));
  const hashes = (ids: Set<string>) => new Set([...ids].map((id) => hashOf.get(id)!));
  const active = hashes(known.activeMembers);
  const observed = hashes(known.observed);
  let { remaining } = options;
  let admitted = 0;
  const planned: Planned[] = [];
  for (const item of batch) {
    if (crawl.admitted_url_count + admitted >= options.ceiling) break;
    const twin = hostTwinHash(item.url);
    if (twin && observed.has(twin)) continue;
    const selected = item.disposition === 'analyze' && (remaining ?? 0) > 0;
    if (selected && !active.has(item.hash) && remaining !== null) remaining--;
    if (selected) active.add(item.hash);
    if (!observed.has(item.hash)) admitted++;
    observed.add(item.hash);
    planned.push({ item, selected });
  }
  return { planned, remaining };
}

async function writeAdmission(trx: Database, crawl: Crawl, planned: Planned[], source: string) {
  const ids = await upsertSiteUrls(
    trx,
    crawl,
    planned.map((entry) => entry.item),
  );
  const idOf = (entry: Planned) => ids.get(entry.item.hash)!;
  const selected = planned.filter((entry) => entry.selected);
  await activateMemberships(trx, crawl, selected.map(idOf), source);
  const admitted = await insertObservations(
    trx,
    crawl,
    planned.map((entry) => candidateObservation(idOf(entry), entry.item, null)),
  );
  await enqueueCrawlTasks(
    trx,
    crawl,
    selected.map((entry) => analyzeSeed(idOf(entry), entry.item)),
    'admit',
  );
  return { ids, admitted };
}

export async function admitSample(
  trx: Database,
  crawl: Crawl,
  candidates: Candidate[],
  runtime: Runtime | undefined,
  settings: Settings = frontierSettings(),
) {
  const live = await trx
    .selectFrom('site_crawls')
    .select('admitted_url_count')
    .where('id', '=', crawl.id)
    .where('workspace_id', '=', crawl.workspace_id)
    .executeTakeFirstOrThrow();
  const current = { ...crawl, admitted_url_count: live.admitted_url_count };
  const remaining = await automaticRemaining(trx, current, runtime);
  const ceiling = Math.min(requestedTarget(current, settings), settings.sampleCap);
  const scope = crawlScope(current);
  const batch = orderedUnique(
    candidates.filter((item) => classifyUrlAdmission(item.url, scope).accepted),
  ).slice(0, settings.batch);
  const known = await readAdmissionState(
    trx,
    current,
    batch.flatMap((item) => [item.hash, hostTwinHash(item.url) ?? '']).filter(Boolean),
  );
  const plan = planAdmission(current, batch, known, { ceiling, remaining });
  const automatic =
    Number(record(current.configuration)[crawlPolicy.automatic_monitor_limit_key]) || 0;
  const { ids, admitted } = await writeAdmission(
    trx,
    current,
    plan.planned,
    automatic <= 0 ? 'free_sample' : 'bootstrap',
  );
  return {
    admitted,
    sampleCapped: plan.remaining !== null && plan.remaining <= 0,
    siteUrlIds: ids,
  };
}

export async function releaseNonPage(
  trx: Database,
  crawl: Crawl,
  hash: string,
  failure: { errorCode: string; statusCode: number | null },
  { record }: { record: boolean },
) {
  if (canonicalIdentity(crawl.root_url).hash === hash) return false;
  const outcome = taskOutcome(failure);
  if (outcome !== 'excluded' && outcome !== 'not_page' && outcome !== 'gone') return false;
  const status = failure.statusCode ?? 0;
  const url = record
    ? await trx
        .updateTable('site_urls')
        .set({
          corpus_disposition: 'exclude',
          disposition_reason: (failure.errorCode || `http_${String(status)}`).slice(0, 32),
          disposition_version: crawlPolicy.disposition_version,
        })
        .where('workspace_id', '=', crawl.workspace_id)
        .where('project_id', '=', crawl.project_id)
        .where('url_hash', '=', hash)
        .returning('id')
        .executeTakeFirst()
    : await trx
        .selectFrom('site_urls')
        .select('id')
        .where('workspace_id', '=', crawl.workspace_id)
        .where('project_id', '=', crawl.project_id)
        .where('url_hash', '=', hash)
        .executeTakeFirst();
  if (url) await deactivateSystemMemberships(trx, crawl, [url.id]);
  return true;
}

export async function deactivateSystemMemberships(
  trx: Database,
  crawl: Crawl,
  siteUrlIds: string[],
) {
  if (!siteUrlIds.length) return;
  const now = new Date();
  await trx
    .updateTable('monitored_site_urls')
    .set({ active: false, deselected_at: now, updated_at: now })
    .where('workspace_id', '=', crawl.workspace_id)
    .where('project_id', '=', crawl.project_id)
    .where('site_url_id', 'in', siteUrlIds)
    .where('active', '=', true)
    .where('fill_order', 'is', null)
    .execute();
}
