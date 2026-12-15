import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { TERMINAL_CRAWL_STATUSES } from '@citeladder/contracts/site-health';
import { sql } from 'kysely';
import { canonicalHash } from '../canonical-json.ts';
import { readFactsOnce } from './facts-sql.ts';
import { policy } from '../config.ts';
import { subjectXactLock } from '../db/advisory-lock.ts';
import type { Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import { compareText, scalarText } from '../text-order.ts';
import { onlyOf } from '../lists.ts';
import {
  compareCrawls,
  expectedKey,
  type ChangeObservation,
  type ChangePage,
  type ExpectedChange,
  type PresenceScope,
  type RuleState,
} from './change-compare.ts';
import { inventoryCrawlIds } from './reads/crawl.ts';
import type { SiteTask } from '../queue/task-queue.ts';
import {
  heldBySlot,
  loadScope,
  runInTransaction,
  type Crawl,
  type SiteTaskContext,
} from './site-task.ts';
import { enqueueTerminalAnalyticsRefresh } from './terminal-handoff.ts';
import { isPageRerun, pageRerunSql } from './page-rerun.ts';
import { expectedRuleOutcome } from '../opportunities/verification-decisions.ts';

const p = policy.site_health.change_intel;
const SCOPE_KEYS = ['discovery_mode', 'sample_mode', 'root_registrable_domain'] as const;
const RULE_FIELDS = new Map(Object.entries(p.field_rules).map(([field, rule]) => [rule, field]));

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
function rootOrigin(crawl: Pick<Crawl, 'root_url'>) {
  const [, scheme = '', authority = ''] = /^([^:/?#]+):\/\/([^/?#]*)/.exec(crawl.root_url) ?? [];
  return `${scheme.toLowerCase()}://${authority.toLowerCase()}`;
}
function crawlScopeHash(crawl: Pick<Crawl, 'configuration'>) {
  const configuration = record(crawl.configuration);
  return canonicalHash(
    Object.fromEntries(SCOPE_KEYS.map((key) => [key, configuration[key] ?? null])),
    false,
  );
}
type CrawlScope = Pick<Crawl, 'root_url' | 'configuration'>;
export const sameScope = (a: CrawlScope, b: CrawlScope) =>
  rootOrigin(a) === rootOrigin(b) && crawlScopeHash(a) === crawlScopeHash(b);
const sameVersions = (a: Crawl, b: Crawl) =>
  a.analyzer_version === b.analyzer_version && a.extractor_version === b.extractor_version;
const complete = (crawl: Crawl) => crawl.status === 'completed' && crawl.inventory_complete;

async function previousComparableCrawl(db: Database, crawlB: Crawl) {
  const candidates = await db
    .selectFrom('site_crawls')
    .selectAll()
    .where('workspace_id', '=', crawlB.workspace_id)
    .where('project_id', '=', crawlB.project_id)
    .where('id', '!=', crawlB.id)
    .where('status', 'in', TERMINAL_CRAWL_STATUSES)
    .where('analyzed_url_count', '>', 0)
    .where(sql<boolean>`not ${pageRerunSql}`)
    .where('created_at', '<', crawlB.created_at)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(p.max_crawl_candidates)
    .execute();
  return (
    candidates.find(
      (candidate) => sameScope(candidate, crawlB) && sameVersions(candidate, crawlB),
    ) ??
    candidates[0] ??
    null
  );
}

const comparedFacts = readFactsOnce(
  'artifact.normalized_facts',
  (facts) => sql<Record<string, unknown>>`jsonb_build_object(
  'title', ${facts}->'title',
  'meta_description', ${facts}->'meta_description',
  'headings', jsonb_build_object('h1_texts', ${facts}->'headings'->'h1_texts'),
  'canonical_url', ${facts}->'canonical_url',
  'robots', jsonb_build_object('noindex', ${facts}->'robots'->'noindex'),
  'structured_data', jsonb_build_object('has_json_ld', ${facts}->'structured_data'->'has_json_ld'),
  'primary_content_text', ${facts}->'primary_content_text',
  'primary_content_truncated', ${facts}->'primary_content_truncated',
  'primary_content_pre_truncation_length', ${facts}->'primary_content_pre_truncation_length',
  'primary_heading_outline', ${facts}->'primary_heading_outline',
  'dates', jsonb_build_object('modified', ${facts}->'dates'->'modified'),
  'internal_link_count', (SELECT count(*) FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(${facts}->'links'->'anchors') = 'array'
      THEN ${facts}->'links'->'anchors' ELSE '[]'::jsonb END) anchor
    WHERE anchor->>'is_internal' = 'true')
)`,
);

function pageBatch(db: Database, crawl: Crawl, after: { siteUrlId: string; id: string } | null) {
  return db
    .selectFrom('site_page_analyses as analysis')
    .innerJoinLateral(
      (eb) =>
        eb
          .selectFrom('site_fetch_artifacts')
          .select([
            'id',
            'workspace_id',
            'status_code',
            'final_url',
            'normalized_facts',
            'extractor_version',
          ])
          .whereRef('site_fetch_artifacts.id', '=', 'analysis.artifact_id')
          .whereRef('site_fetch_artifacts.crawl_id', '=', 'analysis.crawl_id')
          .offset(0)
          .as('artifact'),
      (join) => join.onTrue(),
    )
    .innerJoin('site_urls as url', 'url.id', 'analysis.site_url_id')
    .innerJoin('site_url_observations as observation', (join) =>
      join
        .onRef('observation.site_url_id', '=', 'analysis.site_url_id')
        .on('observation.crawl_id', '=', crawl.id),
    )
    .select([
      'analysis.id as analysisId',
      'analysis.source_evaluation_ids',
      sql<string>`coalesce(analysis.supersedes_analysis_id, analysis.id)`.as('ownerAnalysisId'),
      'artifact.id as artifactId',
      comparedFacts.as('normalized_facts'),
      'artifact.status_code as artifactStatus',
      'artifact.final_url as artifactFinalUrl',
      'artifact.extractor_version',
      'url.id as siteUrlId',
      'url.normalized_url',
    ])
    .where('analysis.workspace_id', '=', crawl.workspace_id)
    .where('analysis.project_id', '=', crawl.project_id)
    .where('analysis.crawl_id', '=', crawl.id)
    .where('analysis.status', '=', 'completed')
    .where('analysis.is_current', '=', true)
    .where('analysis.analyzer_version', '=', crawl.analyzer_version)
    .where('artifact.workspace_id', '=', crawl.workspace_id)
    .where('artifact.extractor_version', '=', crawl.extractor_version)
    .where('url.workspace_id', '=', crawl.workspace_id)
    .where('observation.workspace_id', '=', crawl.workspace_id)
    .$if(after !== null, (query) =>
      query.where(
        sql<boolean>`(analysis.site_url_id, analysis.id) > (${after?.siteUrlId}::uuid, ${after?.id}::uuid)`,
      ),
    )
    .orderBy('analysis.site_url_id')
    .orderBy('analysis.id')
    .limit(p.page_batch)
    .execute();
}

type PageRow = Awaited<ReturnType<typeof pageBatch>>[number];
type Evaluation = {
  id: string;
  rule_id: string;
  outcome: string;
  severity: string;
  evidence: unknown;
};

async function evaluations(db: Database, workspaceId: string, rows: PageRow[]) {
  const owner = new Map(
    rows.flatMap((row) => (row.source_evaluation_ids ?? []).map((id) => [id, row.analysisId])),
  );
  const byAnalysis = new Map<string, Map<string, Evaluation>>();
  if (!owner.size) return byAnalysis;
  const found = await db
    .selectFrom('site_rule_evaluations')
    .select(['id', 'rule_id', 'outcome', 'severity', 'evidence'])
    .where('workspace_id', '=', workspaceId)
    .where(sql<boolean>`id = any(${[...owner.keys()]}::uuid[])`)
    .where(
      sql<boolean>`analysis_id = any(${[...new Set(rows.map((row) => row.ownerAnalysisId))]}::uuid[])`,
    )
    .where('rule_id', 'in', Object.values(p.field_rules))
    .orderBy('id')
    .execute();
  for (const evaluation of found) {
    const analysisId = owner.get(evaluation.id)!;
    const rules = byAnalysis.get(analysisId) ?? new Map<string, Evaluation>();
    rules.set(evaluation.rule_id, evaluation);
    byAnalysis.set(analysisId, rules);
  }
  return byAnalysis;
}

function textCoverage(facts: Record<string, unknown>, content: string): [string, string | null] {
  if (!content.trim()) return ['unknown', 'no_usable_text'];
  if (facts.primary_content_truncated) return ['partial', 'primary_content_truncated'];
  return ['complete', null];
}
function shingleHash(text: string) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return hash >>> 0;
}
export function contentRecord(facts: Record<string, unknown>, extractorVersion: string) {
  const content = scalarText(facts.primary_content_text);
  const words = content.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const size = Math.min(p.shingle_size, words.length);
  const hashes = new Set<number>();
  for (let i = 0; size && i <= words.length - size; i++)
    hashes.add(shingleHash(words.slice(i, i + size).join(' ')));
  const shingles = [...hashes].sort((a, b) => a - b).slice(0, p.max_shingles);
  const [coverage, reason] = textCoverage(facts, content);
  return {
    shingles,
    heading_outline: Array.isArray(facts.primary_heading_outline)
      ? facts.primary_heading_outline
      : [],
    word_count: words.length,
    modified: record(facts.dates).modified ?? null,
    coverage,
    coverage_reason: reason,
    extractor_version: extractorVersion,
    stored_length: Array.from(content).length,
    pre_truncation_length: facts.primary_content_pre_truncation_length ?? null,
  };
}
function changePage(row: PageRow, rules: Map<string, Evaluation> | undefined): ChangePage {
  const facts = record(row.normalized_facts);
  const states: Record<string, RuleState> = {};
  let intendedIndexable = false;
  for (const [field, ruleId] of Object.entries(p.field_rules)) {
    const evaluation = rules?.get(ruleId);
    if (!evaluation) continue;
    states[field] = {
      outcome: evaluation.outcome,
      severity: evaluation.severity,
      evaluationId: evaluation.id,
    };
    if (field === 'robots_noindex')
      intendedIndexable = record(evaluation.evidence).indexing_intent === 'intended_index';
  }
  return {
    siteUrlId: row.siteUrlId,
    normalizedUrl: row.normalized_url,
    analysisId: row.analysisId,
    artifactId: row.artifactId,
    rules: states,
    intendedIndexable,
    fields: {
      title: scalarText(facts.title),
      meta_description: scalarText(facts.meta_description),
      h1: Array.isArray(record(facts.headings).h1_texts) ? record(facts.headings).h1_texts : [],
      canonical: scalarText(facts.canonical_url),
      robots_noindex: Boolean(record(facts.robots).noindex),
      json_ld_present: Boolean(record(facts.structured_data).has_json_ld),
      internal_link_count: Number(facts.internal_link_count ?? 0),
      http_status: row.artifactStatus,
      redirect_target: row.artifactFinalUrl,
      [p.change_field]: contentRecord(facts, row.extractor_version),
    },
  };
}
async function pages(db: Database, crawl: Crawl) {
  const collected: ChangePage[] = [];
  let after: { siteUrlId: string; id: string } | null = null;
  for (;;) {
    const rows = await pageBatch(db, crawl, after); // NOSONAR
    const rules = await evaluations(db, crawl.workspace_id, rows); // NOSONAR
    for (const row of rows) collected.push(changePage(row, rules.get(row.analysisId)));
    const last = rows.at(-1);
    if (!last || rows.length < p.page_batch || collected.length > p.max_pages) break;
    after = { siteUrlId: last.siteUrlId, id: last.analysisId };
  }
  return { pages: collected.slice(0, p.max_pages), capped: collected.length > p.max_pages };
}

export function declaredCheckField(check: Record<string, unknown>): [string | null, unknown] {
  if (check.kind !== 'site_rule') return [null, null];
  return [
    RULE_FIELDS.get(scalarText(check.rule_id)) ?? null,
    expectedRuleOutcome(check.expected_outcome),
  ];
}
const uuidText = (value: unknown) => scalarText(value).toLowerCase();
function checkTarget(check: Record<string, unknown>, targets: Set<string>) {
  if (check.target_site_url_id != null) return uuidText(check.target_site_url_id);
  return onlyOf(targets) ?? null;
}
function satisfiedCheck(raw: unknown, targets: Set<string>, byUrl: Map<string, ChangePage>) {
  const check = record(raw);
  const target = checkTarget(check, targets);
  const page = target && targets.has(target) ? byUrl.get(target) : undefined;
  const [field, value] = declaredCheckField(check);
  if (!page || !field) return null;
  const rule = page.rules[field];
  const actual = check.kind === 'site_rule' && rule ? rule.outcome : page.fields[field];
  if (!isDeepStrictEqual(actual, value)) return null;
  return { key: expectedKey(page.siteUrlId, field), value: page.fields[field] };
}
async function expectedChanges(db: Database, crawlA: Crawl, crawlB: Crawl, pagesB: ChangePage[]) {
  const expected = new Map<string, ExpectedChange>();
  if (!crawlB.completed_at) return expected;
  const events = await db
    .selectFrom('opportunity_implementation_events')
    .select(['id', 'target_site_url_ids', 'expected_checks'])
    .where('workspace_id', '=', crawlB.workspace_id)
    .where('project_id', '=', crawlB.project_id)
    .where('declared_implemented_at', '>', crawlA.completed_at ?? crawlA.created_at)
    .where('declared_implemented_at', '<=', crawlB.completed_at)
    .orderBy('declared_implemented_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  const byUrl = new Map(pagesB.map((page) => [page.siteUrlId, page]));
  const list = (value: unknown) => (Array.isArray(value) ? value : []);
  for (const event of events) {
    const targets = new Set(list(event.target_site_url_ids).map(uuidText));
    for (const raw of list(event.expected_checks)) {
      const match = satisfiedCheck(raw, targets, byUrl);
      if (match && !expected.has(match.key))
        expected.set(match.key, { eventId: event.id, expectedValue: match.value });
    }
  }
  return expected;
}

function comparisonState(
  crawlA: Crawl | null,
  crawlB: Crawl,
  pagesA: ChangePage[],
  pagesB: ChangePage[],
): [string, string | null] {
  if (!crawlA) return [p.state_unavailable, p.reason_no_previous_crawl];
  if (!sameScope(crawlA, crawlB)) return [p.state_non_comparable, p.reason_scope_mismatch];
  if (!sameVersions(crawlA, crawlB)) return [p.state_non_comparable, p.reason_version_mismatch];
  if (!pagesA.length || !pagesB.length) return [p.state_unavailable, p.reason_no_usable_evidence];
  return [p.state_available, null];
}
function sourceHash(crawlA: Crawl | null, crawlB: Crawl, all: ChangePage[]) {
  const sources = all
    .map((page) => [page.analysisId, page.artifactId])
    .sort((x, y) => compareText(x.join(), y.join()));
  return sha256(JSON.stringify({ crawl_a_id: crawlA?.id ?? null, crawl_b_id: crawlB.id, sources }));
}

async function insertObservations(
  db: Database,
  snapshotId: string,
  workspaceId: string,
  items: ChangeObservation[],
) {
  const now = new Date();
  const rows = items.map((item) => ({
    ...item,
    id: randomUUID(),
    snapshot_id: snapshotId,
    workspace_id: workspaceId,
    before_value: JSON.stringify(item.before_value),
    after_value: JSON.stringify(item.after_value),
    created_at: now,
  }));
  const [first] = rows;
  const chunk = first ? Math.floor(65_535 / Object.keys(first).length) : 1;
  for (let start = 0; start < rows.length; start += chunk) {
    const batch = rows.slice(start, start + chunk);
    await db.insertInto('site_change_observations').values(batch).execute(); // NOSONAR
  }
}

async function observedInventory(
  db: Database,
  crawlB: Crawl,
  pagesA: readonly ChangePage[],
  pagesB: readonly ChangePage[],
) {
  const analyzedB = new Set(pagesB.map((page) => page.siteUrlId));
  const missing = pagesA.map((page) => page.siteUrlId).filter((id) => !analyzedB.has(id));
  if (!missing.length) return new Set<string>();
  const rows = await db
    .selectFrom('site_url_observations')
    .select('site_url_id')
    .distinct()
    .where('workspace_id', '=', crawlB.workspace_id)
    .where('project_id', '=', crawlB.project_id)
    .where('crawl_id', 'in', inventoryCrawlIds(crawlB))
    .where(sql<boolean>`site_url_id = any(${missing}::uuid[])`)
    .execute();
  return new Set(rows.map((row) => row.site_url_id));
}

function predecessorSnapshot(db: Database, crawlB: Crawl) {
  return db
    .selectFrom('site_change_snapshots as s')
    .innerJoin('site_crawls as c', (join) =>
      join.onRef('c.id', '=', 's.crawl_b_id').onRef('c.workspace_id', '=', 's.workspace_id'),
    )
    .select('s.id')
    .where('s.workspace_id', '=', crawlB.workspace_id)
    .where('s.project_id', '=', crawlB.project_id)
    .where(({ eb, or, and }) =>
      or([
        eb('c.created_at', '<', crawlB.created_at),
        and([eb('c.created_at', '=', crawlB.created_at), eb('c.id', '<=', crawlB.id)]),
      ]),
    )
    .orderBy('c.created_at', 'desc')
    .orderBy('c.id', 'desc')
    .orderBy('s.created_at', 'desc')
    .orderBy('s.id', 'desc')
    .limit(1)
    .executeTakeFirst();
}

async function changeInput(db: Database, crawlB: Crawl) {
  const crawlA = await previousComparableCrawl(db, crawlB);
  const b = await pages(db, crawlB);
  const a = crawlA ? await pages(db, crawlA) : { pages: [], capped: false };
  const all = [...a.pages, ...b.pages];
  const [state, reason] = comparisonState(crawlA, crawlB, a.pages, b.pages);
  const available = state === p.state_available;
  const capped = a.capped || b.capped;
  const completePair = Boolean(crawlA && complete(crawlA) && complete(crawlB) && !capped);
  const presenceScope: PresenceScope = completePair
    ? { completePair, inventoryB: await observedInventory(db, crawlB, a.pages, b.pages) }
    : { completePair: false };
  const observations =
    crawlA && available
      ? compareCrawls(a.pages, b.pages, {
          ...presenceScope,
          expected: await expectedChanges(db, crawlA, crawlB, b.pages),
        })
      : [];
  const hash = sourceHash(crawlA, crawlB, all);
  return { crawlA, a, b, all, hash, state, reason, capped, completePair, observations };
}
type ChangeInput = Awaited<ReturnType<typeof changeInput>>;

async function writeChangeSnapshot(db: Database, crawlB: Crawl, input: ChangeInput) {
  const { crawlA, a, b, all, hash, state, reason, capped, completePair, observations } = input;
  await subjectXactLock(db, `site-change-snapshots:${crawlB.project_id}`);
  const existing = await db
    .selectFrom('site_change_snapshots')
    .select('id')
    .where('workspace_id', '=', crawlB.workspace_id)
    .where('crawl_a_id', crawlA ? '=' : 'is', crawlA?.id ?? null)
    .where('crawl_b_id', '=', crawlB.id)
    .where('source_hash', '=', hash)
    .where('analyzer_version', '=', p.analyzer_version)
    .executeTakeFirst();
  if (existing) return existing.id;
  const previous = await predecessorSnapshot(db, crawlB);
  const counts: Record<string, number> = {};
  for (const item of observations) counts[item.change_class] = (counts[item.change_class] ?? 0) + 1;
  const sharedPages = new Set(a.pages.map((page) => page.siteUrlId));
  const id = randomUUID();
  await db
    .insertInto('site_change_snapshots')
    .values({
      id,
      workspace_id: crawlB.workspace_id,
      project_id: crawlB.project_id,
      crawl_a_id: crawlA?.id ?? null,
      crawl_b_id: crawlB.id,
      supersedes_id: previous?.id ?? null,
      state,
      reason_code: reason,
      root_origin: rootOrigin(crawlB),
      crawl_scope_hash: crawlScopeHash(crawlB),
      source_hash: hash,
      source_analysis_ids: [...new Set(all.map((page) => page.analysisId))].sort(compareText),
      source_artifact_ids: [...new Set(all.map((page) => page.artifactId))].sort(compareText),
      analyzer_version: p.analyzer_version,
      page_analyzer_version: crawlB.analyzer_version,
      extractor_version: crawlB.extractor_version,
      complete_pair: completePair,
      coverage: JSON.stringify({
        crawl_a_pages: a.pages.length,
        crawl_b_pages: b.pages.length,
        shared_pages: new Set(
          b.pages.map((page) => page.siteUrlId).filter((x) => sharedPages.has(x)),
        ).size,
        evidence_page_limit_reached: capped,
      }),
      summary: JSON.stringify({ total: observations.length, counts_by_class: counts }),
      limitations: [
        ...(completePair ? [] : ['partial_crawl_shared_urls_only']),
        ...(reason ? [reason] : []),
        ...(capped ? ['evidence_page_limit_reached'] : []),
      ],
      created_at: new Date(),
    })
    .execute();
  await insertObservations(db, id, crawlB.workspace_id, observations);
  return id;
}

export async function runChangeIntel(ctx: SiteTaskContext, claimed: SiteTask) {
  ctx.signal.throwIfAborted();
  const scope = await loadScope(ctx.db, claimed);
  if (!scope || !heldBySlot(scope.task, claimed, ctx.owner)) return;
  const input = isPageRerun(scope.crawl) ? null : await changeInput(ctx.db, scope.crawl);
  await runInTransaction(ctx, claimed, async (trx, crawl) => {
    const snapshot = input && (await writeChangeSnapshot(trx, crawl, input));
    await enqueueTerminalAnalyticsRefresh(trx, crawl, snapshot);
  });
}
