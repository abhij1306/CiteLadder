import { sql } from 'kysely';
import { policy } from '../config.ts';
import { groundedSql } from '../prompts/observed-queries.ts';
import { readSeedQueries } from '../prompts/seed-queries.ts';
import { WorkspaceScope } from '../db/workspace-scope.ts';
import { strings } from '../db/json.ts';
import { isoDateText, utcText } from '../db/timestamps.ts';
import { parseUuid } from '../http/uuid.ts';
import { readProjectReadiness } from '../integrations/readiness.ts';
import { getAction, listActions } from '../opportunities/actions.ts';
import { listDifferentiationReports } from '../source-pages/differentiation-reads.ts';
import { productDetail } from '../commerce/product-detail.ts';
import { productMetrics } from '../commerce/products.ts';
import { catalogSummary } from '../commerce/reads.ts';
import { readiness, datasetPage, runSummaries } from '../search-intelligence/reads.ts';
import { mcpPolicy } from './config.ts';
import { noCatalog, shoppingTotals } from './views-work.ts';
import { appLink } from './links.ts';
import {
  cursorOffset,
  decodeCursor,
  encodeCursor,
  offsetPage,
  pagination,
  reference,
  unavailable,
} from './data.ts';
import { McpInputError, type Evidence, type ProjectRead } from './types.ts';

type Page = { cursor?: string | null; limit?: number | null };
const AGGREGATE_KINDS = new Set<string>([
  'backlink_summary',
  'referring_domains',
  'destination_pages',
]);

export function latestDemandSnapshot({ db, scope }: ProjectRead) {
  return new WorkspaceScope(scope.workspaceId)
    .selectFrom(db, 'demand_snapshots')
    .selectAll()
    .select([
      isoDateText(sql.ref('window_start')).as('start'),
      isoDateText(sql.ref('window_end')).as('end'),
    ])
    .where('project_id', '=', scope.projectId)
    .orderBy('window_end', 'desc')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
}

export async function demandSnapshot(read: ProjectRead): Promise<Evidence> {
  const row = await latestDemandSnapshot(read);
  if (!row) return unavailable('no_demand_snapshot');
  return {
    state: 'available',
    window: { start: row.start, end: row.end },
    summary: row.summary,
    coverage: row.coverage,
    comparison: row.comparison,
    artifact_refs: [reference('demand_snapshot', row.id)],
  };
}

export async function actionsRead(
  { db, scope, origin }: ProjectRead,
  args: Page & { action_id?: string | null; status?: string | null; query?: string | null },
): Promise<Evidence> {
  if (args.action_id) {
    const action = await getAction(db, scope.workspaceId, args.action_id);
    if (action.project_id !== scope.projectId)
      throw new McpInputError('Action was not found in this project');
    return {
      state: 'available',
      action: { ...action, link: appLink(origin, `/actions/${action.id}`, scope.projectId) },
      artifact_refs: [reference('action', action.id)],
    };
  }
  const page = await listActions(db, scope, {
    status: args.status ?? null,
    q: args.query ?? null,
    target_kind: null,
    cursor: args.cursor ?? null,
    limit: args.limit ?? policy.opportunity.actions.ACTION_LIST_DEFAULT_LIMIT,
  });
  const items = page.items.map((item) => ({
    ...item,
    link: appLink(origin, `/actions/${item.id}`, scope.projectId),
  }));
  return {
    state: 'available',
    items,
    status_counts: page.status_counts,
    pagination: pagination(items, page.next_cursor),
    artifact_refs: items.map((item) => reference('action', item.id)),
  };
}

export async function differentiationRead({ db, scope }: ProjectRead): Promise<Evidence> {
  const items = await listDifferentiationReports(
    db,
    scope,
    policy.agent.differentiation_report_limit,
  );
  return { state: 'available', items };
}

export async function shelfRead(
  read: ProjectRead,
  args: Page & {
    view?: 'products' | 'overview';
    holder_id?: string | null;
    source?: 'catalog' | 'all' | null;
    category_id?: string | null;
    window_days?: number | null;
  },
): Promise<Evidence> {
  const windowDays = args.window_days ?? policy.commerce.products.default_window_days;
  if (!policy.commerce.products.window_days.includes(windowDays))
    throw new McpInputError(
      `window_days is one of ${policy.commerce.products.window_days.join(', ')}`,
    );
  const { db, scope } = read;
  if (args.view === 'overview') return shoppingTotals(read, { ...args, window_days: windowDays });
  const executions = { windowDays, engine: null, promptSet: null };
  if (args.holder_id)
    return { state: 'available', ...(await productDetail(db, scope, args.holder_id, executions)) };
  const { product_total, categories, projection } = await catalogSummary(db, scope);
  if (projection.applicability !== 'applicable' && !product_total)
    return noCatalog(projection.applicability);
  const products = await productMetrics(db, scope, {
    ...executions,
    source: args.source ?? 'catalog',
    category: args.category_id ?? null,
    q: null,
    sort: 'visibility',
    cursor: args.cursor ?? null,
    limit: args.limit ?? policy.commerce.products.page_size,
  });
  return {
    state: 'available',
    categories: categories.map(({ id, name, product_count }) => ({ id, name, product_count })),
    window_days: products.window_days,
    executions: products.executions,
    products: products.items,
    pagination: pagination(products.items, products.next_cursor, products.total),
  };
}

export function integrationStatus({ db, scope }: ProjectRead): Promise<Evidence> {
  return readProjectReadiness(db, scope);
}

function portfolioCursor(cursor: string, filters: string) {
  const [key, at, id] = decodeCursor(cursor, 3);
  if (key !== filters || !at || Number.isNaN(Date.parse(at)) || !parseUuid(id))
    throw new McpInputError('cursor is invalid for this selection');
  return { at, id };
}

export async function promptPortfolio(
  { db, scope }: ProjectRead,
  args: Page & {
    prompt_set_id?: string | null;
    cohort?: string | null;
    intent?: string | null;
    active_only?: boolean;
  },
): Promise<Evidence> {
  let query = new WorkspaceScope(scope.workspaceId)
    .selectFrom(db, 'projects')
    .innerJoin('prompt_sets as s', 's.project_id', 'projects.id')
    .innerJoin('prompts as p', 'p.prompt_set_id', 's.id')
    .leftJoin('topics as t', 't.id', 'p.topic_id')
    .select([
      'p.id',
      'p.prompt_set_id',
      's.name as prompt_set_name',
      'p.topic_id',
      't.name as topic',
      'p.text',
      'p.intent',
      'p.buyer_stage',
      'p.prompt_intent',
      'p.cohort',
      'p.enabled',
      'p.status',
      'p.origin',
      'p.created_at',
    ])
    .select(utcText(sql.ref('p.created_at')).as('cursor_at'))
    .select(groundedSql(sql`p.generation_evidence->'evidence_refs'`).as('grounded'))
    .where('projects.id', '=', scope.projectId);
  if (args.prompt_set_id) query = query.where('s.id', '=', args.prompt_set_id);
  if (args.active_only)
    query = query.where('p.enabled', '=', true).where('p.status', '=', 'active');
  if (args.cohort) query = query.where('p.cohort', '=', args.cohort);
  if (args.intent) query = query.where('p.intent', '=', args.intent);
  const filters = JSON.stringify([
    args.prompt_set_id ?? null,
    args.cohort ?? null,
    args.intent ?? null,
    !!args.active_only,
  ]);
  if (args.cursor) {
    const { at, id } = portfolioCursor(args.cursor, filters);
    query = query.where(sql<boolean>`(p.created_at,p.id) > (${at}::timestamptz,${id}::uuid)`);
  }
  const count = args.limit ?? mcpPolicy.default_list_limit;
  const rows = await query
    .orderBy('p.created_at')
    .orderBy('p.id')
    .limit(count + 1)
    .execute();
  const selected = rows.slice(0, count);
  const last = selected.at(-1);
  const items = selected.map(({ enabled, cursor_at: _at, ...row }) => ({
    ...row,
    active: enabled && row.status === 'active',
    record_uri: `citeladder://prompt/${row.id}`,
  }));
  return {
    state: 'available',
    ...(await portfolioTopics({ db, scope }, args.cursor)),
    items,
    pagination: pagination(
      items,
      rows.length > count && last ? encodeCursor(filters, last.cursor_at, last.id) : null,
    ),
  };
}

async function portfolioTopics(
  { db, scope }: Pick<ProjectRead, 'db' | 'scope'>,
  cursor: string | null | undefined,
) {
  if (cursor) return {};
  const topics = await new WorkspaceScope(scope.workspaceId)
    .selectFrom(db, 'projects')
    .innerJoin('topics as t', 't.project_id', 'projects.id')
    .select(['t.id', 't.name', 't.description'])
    .where('projects.id', '=', scope.projectId)
    .orderBy('t.name')
    .orderBy('t.id')
    .limit(mcpPolicy.max_list_limit + 1)
    .execute();
  return {
    topics: topics.slice(0, mcpPolicy.max_list_limit),
    topics_truncated: topics.length > mcpPolicy.max_list_limit,
  };
}

export async function seedQueriesRead({ db, scope }: ProjectRead): Promise<Evidence> {
  const { sources } = await readSeedQueries(db, scope.workspaceId, scope.projectId);
  if (!sources.length) return unavailable('no_search_data');
  const topics = new Map(
    (
      await db
        .selectFrom('topics')
        .select(['id', 'name'])
        .where('project_id', '=', scope.projectId)
        .execute()
    ).map((row) => [row.id, row.name]),
  );
  return {
    state: 'available',
    sources: sources.map(({ source, queries }) => ({
      source,
      queries: queries.map((query) => ({ ...query, topic: topics.get(query.topic_id) ?? null })),
    })),
  };
}

const runSummary = <
  Run extends { call_plan: unknown; planned_datasets?: unknown; frozen_scope: unknown },
>({
  call_plan: _plan,
  planned_datasets: _datasets,
  frozen_scope: _scope,
  ...run
}: Run) => run;

export async function searchIntelligence(
  { db, scope }: ProjectRead,
  args: Page,
): Promise<Evidence> {
  const result = await readiness(db, {
    workspace: new WorkspaceScope(scope.workspaceId),
    projectId: scope.projectId,
  });
  const selection = ['research_datasets'];
  const page = offsetPage(result.datasets, {
    offset: cursorOffset(args.cursor, selection),
    limit: args.limit ?? mcpPolicy.default_list_limit,
    selection,
  });
  const datasets = page.items.map((row) => ({
    ...row,
    record_uri: `citeladder://search_dataset/${row.id}`,
    aggregate_not_individual_links: AGGREGATE_KINDS.has(row.dataset_kind),
  }));
  return {
    ...(result.datasets.length
      ? { state: 'available' }
      : { state: 'unavailable', reason: 'no_research_datasets' }),
    connected: result.connected,
    owned_targets: result.owned_targets,
    competitors: result.competitors,
    latest_run: result.latest_run && runSummary(result.latest_run),
    datasets,
    pagination: page.pagination,
    artifact_refs: datasets.map((row) => reference('search_dataset', row.id)),
  };
}

export async function researchRuns({ db, scope }: ProjectRead, args: Page): Promise<Evidence> {
  let offset = 0;
  if (args.cursor) {
    const [key, at] = decodeCursor(args.cursor, 2);
    offset = Number(at);
    if (key !== 'research_runs' || !Number.isSafeInteger(offset) || offset < 0)
      throw new McpInputError('cursor is invalid');
  }
  const count = args.limit ?? mcpPolicy.default_list_limit;
  const runs = await runSummaries(
    db,
    { workspace: new WorkspaceScope(scope.workspaceId), projectId: scope.projectId },
    { offset, limit: count + 1 },
  );
  const items = runs.slice(0, count).map((run) => ({
    id: run.id,
    status: run.status,
    awaiting_confirmation: run.status === 'reviewed' && run.confirmed_at === null,
    action: run.action,
    planned_calls: run.planned_calls,
    completed_calls: run.completed_calls,
    error_code: run.error_code,
    expires_at: run.expires_at.toISOString(),
    confirmed_at: run.confirmed_at?.toISOString() ?? null,
    cancelled_at: run.cancelled_at?.toISOString() ?? null,
    completed_at: run.completed_at?.toISOString() ?? null,
    created_at: run.created_at.toISOString(),
  }));
  return {
    state: 'available',
    view: 'runs',
    items,
    pagination: pagination(
      items,
      runs.length > count ? encodeCursor('research_runs', offset + count) : null,
    ),
  };
}

export async function searchDataset(
  { db, scope }: ProjectRead,
  args: Page & { dataset_id: string; sort?: string | null; direction: 'asc' | 'desc' },
): Promise<Evidence> {
  const page = await datasetPage(
    db,
    { workspace: new WorkspaceScope(scope.workspaceId), projectId: scope.projectId },
    args.dataset_id,
    {
      cursor: args.cursor ?? null,
      limit: args.limit ?? mcpPolicy.default_list_limit,
      sort: args.sort ?? 'id',
      direction: args.direction,
      search: '',
      minVolume: null,
      intent: '',
    },
  );
  const items = page.rows.map(
    ({ auxiliary: _auxiliary, dataset_id: _dataset, call_id: _call, ...row }) => ({
      ...row,
      record_uri: `citeladder://search_row/${row.id}`,
    }),
  );
  return {
    state: 'available',
    dataset: page.dataset,
    aggregate_not_individual_links: AGGREGATE_KINDS.has(page.dataset.dataset_kind),
    items,
    pagination: pagination(items, page.next_cursor, page.dataset.filtered_saved_count ?? null),
    artifact_refs: [reference('search_dataset', page.dataset.id)],
  };
}

export async function competitorsAndDomains({ db, scope }: ProjectRead) {
  const workspace = new WorkspaceScope(scope.workspaceId);
  const project = () =>
    workspace.selectFrom(db, 'projects').where('projects.id', '=', scope.projectId);
  const [owned, competitors] = await Promise.all([
    project()
      .innerJoin('owned_domains as d', 'd.project_id', 'projects.id')
      .select('d.domain')
      .orderBy('d.domain')
      .execute(),
    project()
      .innerJoin('competitors as c', 'c.project_id', 'projects.id')
      .select(['c.name', 'c.aliases', 'c.domains'])
      .orderBy('c.name')
      .execute(),
  ]);
  return {
    owned_domains: owned.map((row) => row.domain),
    competitors: competitors.map((row) => ({
      name: row.name,
      aliases: strings(row.aliases),
      domains: strings(row.domains),
    })),
  };
}
