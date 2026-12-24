import { randomUUID } from 'node:crypto';
import { searchLanguageOf, surfaceSupports } from '../search-surfaces/locations.ts';
import { asApiErrorCode } from '@citeladder/contracts/error-codes';
import { inTransaction, type Database } from '../db/database.ts';
import { strings } from '../db/json.ts';
import { ApiError, notFound } from '../errors.ts';
import { budget, spendBudget } from '../abuse/usage.ts';
import type { SettingSource } from '../config/settings.ts';
import { resolveSite } from '../projects/site-resolution.ts';
import { controlledFetcher } from '../web-evidence/acquisition.ts';
import { fetchWebsite, type WebsiteFetcher } from '../safe-fetch.ts';
import {
  preferencesBody,
  reviewBody,
  type ReviewInput,
} from '../routes/search-intelligence-contracts.ts';
import { competitorTarget, ownedTargets, type CanonicalTarget } from './targets.ts';
import { canonicalJson } from '../canonical-json.ts';
import {
  buildRequest,
  isBacklinkKind,
  pageEstimateMicrousd,
  quoteDataset,
  scopeHash,
  si,
  type RequestOptions,
} from './requests.ts';
import type { Scope } from './reads.ts';
import { plannedPages, type ResearchPlan } from './plan.ts';
import { runView } from './views.ts';
import { SEARCH_DATASET_KINDS } from '@citeladder/contracts/search-intelligence';
import { reviewConnection } from './credentials.ts';
import { connectionPoolIdentity } from '../providers/credential-identity.ts';

const error = (code: string, message: string) =>
  new ApiError(422, message, { code: asApiErrorCode(code) });
function existing(db: Database, scope: Scope, key: string) {
  return scope.workspace
    .selectFrom(db, 'search_intelligence_runs')
    .selectAll()
    .where('project_id', '=', scope.projectId)
    .where('idempotency_key', '=', key)
    .executeTakeFirst();
}
export async function savedProject(db: Database, scope: Scope) {
  const project = await scope.workspace
    .selectFrom(db, 'projects')
    .selectAll()
    .where('id', '=', scope.projectId)
    .executeTakeFirst();
  if (!project) throw notFound('Project');
  const owned = await scope.workspace
    .selectFrom(db, 'projects')
    .innerJoin('owned_domains', 'owned_domains.project_id', 'projects.id')
    .select(['owned_domains.id', 'owned_domains.domain'])
    .where('projects.id', '=', scope.projectId)
    .orderBy('owned_domains.created_at')
    .orderBy('owned_domains.id')
    .execute();
  const competitors = await scope.workspace
    .selectFrom(db, 'projects')
    .innerJoin('competitors', 'competitors.project_id', 'projects.id')
    .select(['competitors.id', 'competitors.name', 'competitors.domains'])
    .where('projects.id', '=', scope.projectId)
    .execute();
  return { project, targets: ownedTargets(project, owned), competitors };
}
function comparison(saved: Awaited<ReturnType<typeof savedProject>>, id: string) {
  const row = saved.competitors.find((item) => item.id === id);
  if (!row) throw error('competitor_not_found', 'Selected competitor is not in this project');
  const target = competitorTarget(row, strings(row.domains));
  if (!target)
    throw error('unsupported_target', 'Competitor must have one canonical saved website');
  return target;
}
export async function resolveCompetitor(
  target: CanonicalTarget,
  fetcher: WebsiteFetcher = fetchWebsite,
) {
  const site = await resolveSite(target.origin, fetcher).catch(() => null);
  const resolved = site
    ? competitorTarget({ id: target.identity, name: target.label }, [site.url])
    : null;
  if (resolved?.registrable_domain !== target.registrable_domain)
    throw error(
      'unsupported_target',
      `Could not find the exact host of ${target.label}; use the Domain + subdomains scope`,
    );
  return resolved;
}

type Review = ReturnType<typeof reviewBody.parse>;
type SavedProject = Awaited<ReturnType<typeof savedProject>>;
type ResearchScope = RequestOptions['scope'];

function assertSupportedScope(researchScope: ResearchScope, payload: Review) {
  if (researchScope !== 'exact_host') return;
  if (payload.datasets.some((item) => item.kind === 'backlink_history'))
    throw error('unsupported_scope', 'History requires domain and subdomains scope');
  if (
    payload.datasets.some(
      (item) =>
        ['missing_keywords', 'shared_keywords'].includes(item.kind) &&
        ['traffic', 'position'].includes(item.order),
    )
  )
    throw error(
      'unsupported_order',
      'Exact-host comparisons support volume, CPC or difficulty ordering',
    );
}
function assertSavedTargetsUnchanged(current: SavedProject, saved: Map<string, CanonicalTarget>) {
  for (const [id, target] of saved) {
    let same = false;
    try {
      same = canonicalJson(comparison(current, id)) === canonicalJson(target);
    } catch {}
    if (!same) throw error('target_changed', 'Competitors changed; review again');
  }
}
export function pickOwnedTarget(current: SavedProject, ownedTargetId: Review['owned_target_id']) {
  let target: SavedProject['targets'][number] | undefined;
  if (ownedTargetId) target = current.targets.find((item) => item.identity === ownedTargetId);
  else if (current.targets.length === 1) target = current.targets[0];
  if (!target) throw error('unsupported_target', 'Select one eligible saved canonical website');
  return target;
}
async function assertPreviousRun(
  trx: Database,
  scope: Scope,
  previousRunId: Review['previous_run_id'],
) {
  if (!previousRunId) return;
  const found = await scope.workspace
    .selectFrom(trx, 'search_intelligence_runs')
    .select('id')
    .where('project_id', '=', scope.projectId)
    .where('id', '=', previousRunId)
    .executeTakeFirst();
  if (!found) throw notFound('Previous run');
}
/** The workspace's frozen DataForSEO connection and its account identity. */
async function frozenConnection(
  trx: Database,
  scope: Scope,
  connectionId: Review['connection_id'],
  encryptionKey: string,
) {
  const connection = await reviewConnection(trx, scope.workspace, connectionId);
  const identity = connectionPoolIdentity(connection, encryptionKey);
  return { connection, identity };
}
function assertSupportedMarket(payload: Review, location: number | null, language: string) {
  if (
    payload.datasets.some((item) => !isBacklinkKind(item.kind)) &&
    (!location || !surfaceSupports('google_ai_overview', location, searchLanguageOf(language)))
  )
    throw error('unsupported_market', 'Select a supported Labs location and language');
}
export function datasetDepth(selection: Review['datasets'][number]) {
  if (selection.kind === 'backlink_history') return si.history_max_observations;
  if (SEARCH_DATASET_KINDS[selection.kind].fixedDepth) return 1;
  return selection.depth;
}
function reusableSnapshot(
  trx: Database,
  scope: Scope,
  o: { hash: string; depth: number; at: Date },
) {
  return scope.workspace
    .selectFrom(trx, 'search_intelligence_datasets')
    .selectAll()
    .where('project_id', '=', scope.projectId)
    .where('scope_hash', '=', o.hash)
    .where('status', '=', 'published')
    .where('coverage', 'in', ['complete', 'empty'])
    .where('requested_rows', '>=', o.depth)
    .where('published_at', '>=', new Date(o.at.getTime() - si.reuse_days * 86400000))
    .orderBy('published_at', 'desc')
    .executeTakeFirst();
}
async function planDatasets(
  trx: Database,
  scope: Scope,
  c: {
    payload: Review;
    target: CanonicalTarget;
    resolved: Map<string, CanonicalTarget>;
    researchScope: ResearchScope;
    location: number | null;
    language: string;
    reuse: boolean;
    at: Date;
  },
) {
  const { payload, target, resolved, researchScope, location, language, reuse, at } = c;
  const plan: ResearchPlan[] = [],
    reused: Record<string, unknown>[] = [];
  let total = 0,
    calls = 0,
    plannedRows = 0;
  for (const [index, selection] of payload.datasets.entries()) {
    const compare = ['missing_keywords', 'shared_keywords'].includes(selection.kind);
    const datasetTarget =
      !compare && selection.competitor_id ? resolved.get(selection.competitor_id)! : target;
    const counterpart = compare ? resolved.get(selection.competitor_id!)! : null;
    const depth = datasetDepth(selection);
    const o: RequestOptions = {
      kind: selection.kind,
      target: datasetTarget,
      comparison: counterpart,
      location,
      language,
      limit: Math.min(depth, si.page_size),
      offset: 0,
      scope: researchScope,
      seed: selection.seed,
      grouping: selection.grouping,
      order: selection.order,
      minVolume: selection.min_volume,
      dateFrom: new Date(at.getTime() - si.history_days * 86400000).toISOString().slice(0, 10),
      dateTo: new Date(at.getTime() - 86400000).toISOString().slice(0, 10),
    };
    const first = buildRequest(o),
      hash = scopeHash(o, first.payload);
    const snapshot = reuse ? await reusableSnapshot(trx, scope, { hash, depth, at }) : undefined;
    if (snapshot) {
      reused.push({
        dataset_id: snapshot.id,
        dataset_kind: snapshot.dataset_kind,
        published_at: snapshot.published_at?.toISOString() ?? null,
      });
      continue;
    }
    const quote = quoteDataset(selection.kind, depth);
    total += quote.costMicrousd;
    plannedRows += depth;
    calls += quote.calls;
    plan.push({
      dataset_key: `${index}:${hash}`,
      dataset_kind: selection.kind,
      research_scope: researchScope,
      scope_hash: hash,
      target: datasetTarget,
      comparison: counterpart,
      requested_rows: depth,
      endpoint: first.endpoint,
      request: first.payload,
      page: 0,
      estimated_cost_usd: String(pageEstimateMicrousd(selection.kind, o.limit) / 1e6),
    });
  }
  if (calls > si.max_run_requests)
    throw new ApiError(
      422,
      `This analysis needs ${calls} requests and one analysis can make ${si.max_run_requests}. Lower the number of results or split it into several analyses.`,
    );
  return { plan: plannedPages(plan), reused, total, plannedRows };
}

export function reviewTerms(project: SavedProject['project'], payload: Review) {
  const saved = preferencesBody.parse(project.search_intelligence_preferences);
  return preferencesBody.parse({
    research_scope: payload.research_scope ?? saved.research_scope,
    owned_target_id: payload.owned_target_id,
    competitor_ids: [...new Set(payload.datasets.flatMap((item) => item.competitor_id ?? []))],
    location_code: payload.location_code || project.serp_location_code || null,
    language_code:
      payload.language_code.trim().toLowerCase() ||
      project.serp_language_code ||
      project.language_code,
    reuse_recent: payload.reuse_recent && !['refresh', 'increase_depth'].includes(payload.action),
    depths: {
      ...saved.depths,
      ...Object.fromEntries(
        payload.datasets
          .filter((item) => Object.hasOwn(si.default_depths, item.kind))
          .map((item) => [item.kind, item.depth]),
      ),
    },
  });
}
export async function createReview(
  db: Database,
  scope: Scope,
  actorId: string,
  key: string,
  input: ReviewInput,
  encryptionKey: string,
  options: {
    now?: Date;
    resolve?: typeof resolveCompetitor;
    env?: SettingSource;
  } = {},
) {
  const prior = await existing(db, scope, key);
  if (prior) return runView(prior);
  const initial = await savedProject(db, scope),
    payload = reviewBody.parse(input);
  const savedScope = preferencesBody.parse(
    initial.project.search_intelligence_preferences,
  ).research_scope;
  const researchScope = payload.research_scope ?? savedScope;
  assertSupportedScope(researchScope, payload);
  const saved = new Map<string, CanonicalTarget>();
  for (const item of payload.datasets)
    if (item.competitor_id) saved.set(item.competitor_id, comparison(initial, item.competitor_id));
  const resolve =
    options.resolve ??
    ((target: CanonicalTarget) => resolveCompetitor(target, controlledFetcher(db)));
  if (researchScope === 'exact_host' && saved.size && !options.resolve)
    await spendBudget(
      db,
      budget('competitor_host_check', options.env ?? process.env),
      scope.workspace.workspaceId,
      { amount: saved.size },
    );
  const resolved = new Map(
    researchScope === 'exact_host'
      ? await Promise.all(
          [...saved].map(async ([id, target]) => [id, await resolve(target)] as const),
        )
      : saved,
  );
  return inTransaction(db, async (trx) => {
    await scope.workspace
      .selectFrom(trx, 'projects')
      .select('id')
      .where('id', '=', scope.projectId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    const replay = await existing(trx, scope, key);
    if (replay) return runView(replay);
    const current = await savedProject(trx, scope);
    assertSavedTargetsUnchanged(current, saved);
    const target = pickOwnedTarget(current, payload.owned_target_id);
    await assertPreviousRun(trx, scope, payload.previous_run_id);
    const { connection, identity } = await frozenConnection(
      trx,
      scope,
      payload.connection_id,
      encryptionKey,
    );
    const at = options.now ?? new Date();
    const terms = { ...reviewTerms(current.project, payload), research_scope: researchScope };
    const { location_code: location, language_code: language, reuse_recent: reuse } = terms;
    assertSupportedMarket(payload, location, language);
    const { plan, reused, total, plannedRows } = await planDatasets(trx, scope, {
      payload,
      target,
      resolved,
      researchScope,
      location,
      language,
      reuse,
      at,
    });
    const run = await trx
      .insertInto('search_intelligence_runs')
      .values({
        id: randomUUID(),
        workspace_id: scope.workspace.workspaceId,
        project_id: scope.projectId,
        actor_user_id: actorId,
        previous_run_id: payload.previous_run_id,
        connection_id: connection.id,
        connection_revision: connection.credential_revision,
        account_identity: identity,
        credential_source: 'byok',
        status: 'reviewed',
        action: payload.action,
        idempotency_key: key,
        frozen_scope: JSON.stringify({
          research_scope: researchScope,
          owned_target: target,
          location_code: location,
          language_code: language,
          datasets: payload.datasets,
          connection_id: connection.id,
          connection_revision: connection.credential_revision,
        }),
        call_plan: JSON.stringify(plan),
        reused_datasets: JSON.stringify(reused),
        pricing_version: si.price_version,
        estimated_cost_usd: (total / 1e6).toFixed(6),
        planned_calls: plan.length,
        planned_rows: plannedRows,
        expires_at: new Date(at.getTime() + si.review_ttl_seconds * 1000),
        created_at: at,
        updated_at: at,
        analytics_task_id: null,
        cancelled_at: null,
        completed_at: null,
        confirmed_at: null,
        provider_reported_cost_usd: null,
        completed_calls: 0,
        received_rows: 0,
        uncertain_calls: 0,
        error_code: '',
        error_detail: '',
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (payload.save_as_defaults)
      await trx
        .updateTable('projects')
        .set({ search_intelligence_preferences: terms })
        .where('workspace_id', '=', scope.workspace.workspaceId)
        .where('id', '=', scope.projectId)
        .execute();
    return runView(run);
  });
}
