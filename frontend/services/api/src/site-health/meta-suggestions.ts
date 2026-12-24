import { randomUUID } from 'node:crypto';

import {
  isMetaSuggestionRule,
  META_SUGGESTION_BATCH_MAX,
  metaSuggestionField,
  type MetaSuggestion,
  type MetaSuggestionRequestResponse,
  type MetaSuggestionRule,
  type MetaSuggestions,
} from '@citeladder/contracts/site-health';
import type { ApiErrorCode } from '@citeladder/contracts/error-codes';
import type { MetaSuggestionGenerateRequest } from '@citeladder/contracts/site-health-requests';
import { sql } from 'kysely';

import { policy } from '../config.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { record, strings } from '../db/json.ts';
import { ApiError } from '../errors.ts';
import type { StartOnce } from '../public-api/idempotency.ts';
import { enqueueTask } from '../queue/enqueue.ts';
import type { QueueTask } from '../queue/task-queue.ts';
import { compareText, scalarText } from '../text-order.ts';
import { latestPagesQuery, type ViewCrawl } from './reads/crawl.ts';
import { issueGroup } from './reads/issues.ts';

const P = policy.meta_suggestions;
const SOURCE_MAX_CHARS = 4000;
const BODY_READ_CHARS = 4 * P.body_excerpt_chars;

export const lengthRange = (rule: MetaSuggestionRule) =>
  policy.site_health.page_analysis.rules.on_page_thresholds[
    metaSuggestionField(rule) === 'title' ? 'title_length' : 'meta_description_length'
  ];

export function cleanText(value: unknown, cap: number) {
  return [...scalarText(value).replaceAll(/\s+/gu, ' ').trim()].slice(0, cap).join('');
}

export async function pageEvidence(db: Database, crawl: ViewCrawl, siteUrlIds: readonly string[]) {
  if (!siteUrlIds.length) return new Map<string, PageEvidence>();
  const rows = await latestPagesQuery(db, crawl)
    .where('u.id', 'in', [...siteUrlIds])
    .select([
      'u.id as site_url_id',
      'u.normalized_url',
      'a.page_kind',
      sql<unknown>`jsonb_build_object(
        'title', f.normalized_facts->'title',
        'meta_description', f.normalized_facts->'meta_description',
        'h1', f.normalized_facts->'headings'->'h1_texts',
        'h2', f.normalized_facts->'headings'->'h2_texts',
        'body', left(f.normalized_facts->'body'->>'text', ${BODY_READ_CHARS}::int)
      )`.as('facts'),
    ])
    .execute();
  return new Map(
    rows.map((row) => {
      const facts = record(row.facts);
      const evidence = {
        url: row.normalized_url,
        page_kind: row.page_kind,
        title: cleanText(facts.title, SOURCE_MAX_CHARS),
        meta_description: cleanText(facts.meta_description, SOURCE_MAX_CHARS),
        h1: strings(facts.h1)
          .slice(0, P.max_h1)
          .map((text) => cleanText(text, 300)),
        h2: strings(facts.h2)
          .slice(0, P.max_h2)
          .map((text) => cleanText(text, 300)),
        body_excerpt: cleanText(facts.body, P.body_excerpt_chars),
      };
      return [row.site_url_id, evidence] as const;
    }),
  );
}
async function pageFields(
  db: Database,
  crawl: ViewCrawl,
  { ids, field }: Readonly<{ ids: readonly string[]; field: 'title' | 'meta_description' }>,
) {
  if (!ids.length) return new Map<string, string>();
  const rows = await latestPagesQuery(db, crawl)
    .where('u.id', 'in', [...ids])
    .select(['u.id as site_url_id', sql<unknown>`f.normalized_facts->${field}::text`.as('value')])
    .execute();
  return new Map(rows.map((row) => [row.site_url_id, cleanText(row.value, SOURCE_MAX_CHARS)]));
}
export type PageEvidence = {
  url: string;
  page_kind: string;
  title: string;
  meta_description: string;
  h1: string[];
  h2: string[];
  body_excerpt: string;
};

export type SuggestionDraft =
  | { kind: 'ready'; text: string; model: string; inputHash: string }
  | { kind: 'failed'; code: string };

export async function settleSuggestion(
  db: Database,
  task: QueueTask,
  { row, draft }: Readonly<{ row: { id: string }; draft: SuggestionDraft }>,
) {
  const values =
    draft.kind === 'ready'
      ? {
          status: 'ready',
          suggestion: draft.text,
          model: draft.model.slice(0, 255),
          input_hash: draft.inputHash,
          error_code: '',
          generated_at: new Date(),
        }
      : { status: 'failed', error_code: draft.code.slice(0, 64) };
  await db
    .updateTable('page_meta_suggestions')
    .set(values)
    .where('workspace_id', '=', task.workspace_id)
    .where('id', '=', row.id)
    .where('task_id', '=', task.id)
    .where('status', '=', 'pending')
    .execute();
}

export async function failPendingSuggestions(db: Database, task: QueueTask, code: string) {
  await db
    .updateTable('page_meta_suggestions')
    .set({ status: 'failed', error_code: code })
    .where('workspace_id', '=', task.workspace_id)
    .where('task_id', '=', task.id)
    .where('status', '=', 'pending')
    .execute();
}

const refused = (message: string, code: ApiErrorCode) => new ApiError(422, message, { code });

function suggestionView(row: {
  status: string;
  suggestion: string | null;
  model: string | null;
  error_code: string;
  requested_at: Date;
  generated_at: Date | null;
}): MetaSuggestion {
  if (row.status === 'ready' && row.suggestion !== null && row.generated_at && row.model)
    return {
      status: 'ready',
      text: row.suggestion,
      generated_at: row.generated_at.toISOString(),
      model: row.model,
    };
  if (row.status === 'failed') return { status: 'failed', error_code: row.error_code };
  return { status: 'pending', requested_at: row.requested_at.toISOString() };
}

type GroupScope = Readonly<{ workspaceId: string; crawlId: string; groupId: string }>;

async function suggestionGroup(db: Database, scope: GroupScope) {
  const group = await issueGroup(db, scope);
  const ruleId = group.representative.rule_id;
  if (!isMetaSuggestionRule(ruleId))
    throw refused('This issue has no title or meta description to suggest', 'meta_suggestion_rule');
  return { group, ruleId };
}

export async function metaSuggestions(
  db: Database,
  input: GroupScope & Readonly<{ siteUrlIds: readonly string[] }>,
): Promise<MetaSuggestions> {
  const { group, ruleId } = await suggestionGroup(db, input);
  const { crawl } = group;
  const field = metaSuggestionField(ruleId);
  const ids = [...new Set(input.siteUrlIds)];
  if (!ids.length) return { crawl_id: crawl.id, rule_id: ruleId, field, items: [] };
  const [pages, saved] = await Promise.all([
    pageFields(db, crawl, { ids, field }),
    db
      .selectFrom('page_meta_suggestions')
      .selectAll()
      .where('workspace_id', '=', input.workspaceId)
      .where('project_id', '=', crawl.project_id)
      .where('rule_id', '=', ruleId)
      .where('site_url_id', 'in', ids)
      .execute(),
  ]);
  const bySite = new Map(saved.map((row) => [row.site_url_id, row]));
  return {
    crawl_id: crawl.id,
    rule_id: ruleId,
    field,
    items: ids.flatMap((id) => {
      const page = pages.get(id);
      const row = bySite.get(id);
      if (page === undefined && !row) return [];
      return [
        {
          site_url_id: id,
          current: page || null,
          suggestion: row ? suggestionView(row) : null,
        },
      ];
    }),
  };
}

async function eligiblePages(
  db: Database,
  group: Awaited<ReturnType<typeof issueGroup>>,
  request: MetaSuggestionGenerateRequest,
) {
  const ruleId = group.representative.rule_id;
  const chosen =
    request.kind === 'pages'
      ? sql`and i.site_url_id = any(${[...request.site_url_ids]}::uuid[])`
      : sql``;
  const open =
    request.kind === 'all'
      ? sql`and not exists (select 1 from page_meta_suggestions s
          where s.workspace_id = i.workspace_id and s.project_id = i.project_id
            and s.site_url_id = i.site_url_id and s.rule_id = ${ruleId}
            and s.status in ('pending', 'ready'))`
      : sql``;
  const { rows } = await sql<{ site_url_id: string }>`
    select distinct i.site_url_id, u.normalized_url from site_issues i
    join site_urls u on u.id = i.site_url_id and u.workspace_id = i.workspace_id
    where ${group.inGroup} ${chosen} ${open}
    order by u.normalized_url, i.site_url_id`.execute(db);
  return rows.map((row) => row.site_url_id);
}

async function batchToQueue(
  db: Database,
  group: Awaited<ReturnType<typeof issueGroup>>,
  request: MetaSuggestionGenerateRequest,
) {
  const eligible = await eligiblePages(db, group, request);
  if (request.kind === 'pages' && eligible.length !== new Set(request.site_url_ids).size)
    throw refused('Some pages are not affected by this issue', 'meta_suggestion_page_not_affected');
  return eligible.slice(0, META_SUGGESTION_BATCH_MAX).sort(compareText);
}

async function queuedBy(db: Database, workspaceId: string, taskId: string) {
  const row = await db
    .selectFrom('page_meta_suggestions')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('workspace_id', '=', workspaceId)
    .where('task_id', '=', taskId)
    .executeTakeFirstOrThrow();
  return Number(row.count);
}

export async function requestMetaSuggestions(
  db: Database,
  input: GroupScope &
    Readonly<{ userId: string | null; request: MetaSuggestionGenerateRequest; once?: StartOnce }>,
): Promise<{ response: MetaSuggestionRequestResponse; taskId: string | null }> {
  const { group, ruleId } = await suggestionGroup(db, input);
  const { request } = input;
  const { crawl } = group;
  const once: StartOnce = input.once ?? ((start) => inTransaction(db, start));
  const [taskId = null] = await once(async (trx) => {
    const picked = await batchToQueue(trx, group, request);
    if (!picked.length) return [];
    const pages = await pageFields(trx, crawl, { ids: picked, field: metaSuggestionField(ruleId) });
    const now = new Date();
    const taskId = await enqueueTask(trx, {
      workspaceId: input.workspaceId,
      projectId: crawl.project_id,
      kind: P.task_kind,
      payload: { crawl_id: crawl.id, rule_id: ruleId },
      keyParts: [crawl.id, ruleId, randomUUID()],
      maxAttempts: P.task_max_attempts,
    });
    if (taskId === null) throw new Error('Meta suggestion task was not enqueued');
    const rows = await trx
      .insertInto('page_meta_suggestions')
      .values(
        picked.map((siteUrlId) => ({
          id: randomUUID(),
          workspace_id: input.workspaceId,
          project_id: crawl.project_id,
          site_url_id: siteUrlId,
          rule_id: ruleId,
          status: 'pending',
          task_id: taskId,
          source_crawl_id: crawl.id,
          source_value: pages.get(siteUrlId) || null,
          suggestion: null,
          model: null,
          input_hash: null,
          error_code: '',
          requested_by_user_id: input.userId,
          requested_at: now,
          generated_at: null,
        })),
      )
      .onConflict((conflict) => {
        const replace = conflict
          .columns(['workspace_id', 'project_id', 'site_url_id', 'rule_id'])
          .doUpdateSet({
            status: 'pending',
            task_id: (eb) => eb.ref('excluded.task_id'),
            source_crawl_id: (eb) => eb.ref('excluded.source_crawl_id'),
            source_value: (eb) => eb.ref('excluded.source_value'),
            suggestion: null,
            model: null,
            input_hash: null,
            error_code: '',
            requested_by_user_id: (eb) => eb.ref('excluded.requested_by_user_id'),
            requested_at: (eb) => eb.ref('excluded.requested_at'),
            generated_at: null,
          });
        return request.kind === 'all'
          ? replace.where('page_meta_suggestions.status', '=', 'failed')
          : replace;
      })
      .returning('site_url_id')
      .execute();
    return rows.length ? [taskId] : [];
  });
  return {
    response: {
      rule_id: ruleId,
      queued_count: taskId === null ? 0 : await queuedBy(db, input.workspaceId, taskId),
      remaining_count:
        request.kind === 'all'
          ? (await eligiblePages(db, group, request)).length
          : Math.max(0, new Set(request.site_url_ids).size - META_SUGGESTION_BATCH_MAX),
    },
    taskId,
  };
}
