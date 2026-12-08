import { createHash } from 'node:crypto';

import {
  metaSuggestionField,
  metaSuggestionRuleSchema,
  type MetaSuggestionRule,
} from '@citeladder/contracts/site-health';
import { z } from 'zod';

import { policy } from '../config.ts';
import { meterFor } from '../models/metering.ts';
import { metaSuggestionSystem } from '../config/meta-suggestions.ts';
import type { Database } from '../db/database.ts';
import { ApiError } from '../errors.ts';
import { pooled } from '../lists.ts';
import type { ModelGateway } from '../models/gateway.ts';
import { ModelError } from '../models/http.ts';
import { configuredGateway } from '../perception/model-call.ts';
import { payloadString, taskProject, type Executor } from '../queue/executor.ts';
import type { QueueTask } from '../queue/task-queue.ts';
import {
  cleanText,
  failPendingSuggestions,
  lengthRange,
  pageEvidence,
  settleSuggestion,
  type PageEvidence,
  type SuggestionDraft,
} from './meta-suggestions.ts';
import { loadCrawl } from './reads/crawl.ts';

const P = policy.meta_suggestions;
const RESPONSE = z.object({ text: z.string() });
const BATCH_STOPS = new Set([
  'ai_credits_exhausted',
  'ai_pricing_unavailable',
  'entitlement_unresolved',
  'platform_spend_paused',
]);

type Brand = { brand: string; language: string };

function taskRule(task: QueueTask): MetaSuggestionRule {
  return metaSuggestionRuleSchema.parse(payloadString(task, 'rule_id'));
}

function pendingRows(db: Database, task: QueueTask) {
  return db
    .selectFrom('page_meta_suggestions')
    .select(['id', 'site_url_id'])
    .where('workspace_id', '=', task.workspace_id)
    .where('task_id', '=', task.id)
    .where('status', '=', 'pending')
    .orderBy('site_url_id')
    .execute();
}

async function stillPending(db: Database, task: QueueTask, rowId: string) {
  const row = await db
    .selectFrom('page_meta_suggestions')
    .select('id')
    .where('workspace_id', '=', task.workspace_id)
    .where('id', '=', rowId)
    .where('task_id', '=', task.id)
    .where('status', '=', 'pending')
    .executeTakeFirst();
  return row !== undefined;
}

function fits(text: string, rule: MetaSuggestionRule) {
  const range = lengthRange(rule);
  const length = [...text].length;
  return length >= range.min_chars && length <= range.max_chars;
}

async function draft(
  gateway: ModelGateway,
  {
    rule,
    evidence,
    brand,
    signal,
  }: Readonly<{
    rule: MetaSuggestionRule;
    evidence: PageEvidence;
    brand: Brand;
    signal?: AbortSignal;
  }>,
): Promise<SuggestionDraft> {
  const field = metaSuggestionField(rule);
  const system = metaSuggestionSystem(field, lengthRange(rule));
  const user = JSON.stringify({
    field,
    brand: brand.brand,
    language: brand.language,
    page: evidence,
  });
  const inputHash = createHash('sha256').update(system).update('\n').update(user).digest('hex');
  let code = 'invalid_output';
  for (let attempt = 1; attempt <= P.model_max_attempts; attempt++) {
    try {
      const { value, result } = await gateway.structured(system, user, RESPONSE, signal); // NOSONAR
      const text = cleanText(value.text.replace(/^["'“”]+|(?<!["'“”])["'“”]+$/gu, ''), 1000);
      if (text && fits(text, rule))
        return { kind: 'ready', text, model: result.returned_model, inputHash };
      code = 'out_of_range';
    } catch (error) {
      if (!(error instanceof ModelError)) throw error;
      if (error.code !== 'parse') return { kind: 'failed', code: `model_${error.code}` };
    }
  }
  return { kind: 'failed', code };
}

async function projectBrand(db: Database, task: QueueTask, projectId: string): Promise<Brand> {
  const project = await db
    .selectFrom('projects')
    .select(['brand_name', 'language_code'])
    .where('workspace_id', '=', task.workspace_id)
    .where('id', '=', projectId)
    .executeTakeFirstOrThrow();
  return { brand: project.brand_name, language: project.language_code };
}

export function metaSuggestionTask(
  gatewayFactory: () => ModelGateway | null = configuredGateway,
  signal?: AbortSignal,
): Executor {
  return async (task, { db, checkCancelled }) => {
    const projectId = await taskProject(db, task);
    const rule = taskRule(task);
    const pending = await pendingRows(db, task);
    if (!pending.length) return;
    const raw = gatewayFactory();
    if (raw === null) return failPendingSuggestions(db, task, 'model_not_configured');
    const crawlId = payloadString(task, 'crawl_id');
    if (crawlId === null) throw new Error('meta_suggestions payload missing crawl_id');
    const crawl = await loadCrawl(db, task.workspace_id, crawlId);
    const pages = await pageEvidence(
      db,
      crawl,
      pending.map((row) => row.site_url_id),
    );
    const brand = await projectBrand(db, task, projectId);
    const gateway = meterFor(db, task.workspace_id).gateway(raw, 'meta_suggestions');
    const halt: { stop: string | null; failure: { error: unknown } | null } = {
      stop: null,
      failure: null,
    };
    const draftRow = async (row: (typeof pending)[number]) => {
      await checkCancelled('meta_suggestion_call');
      if (!(await stillPending(db, task, row.id))) return;
      const evidence = pages.get(row.site_url_id);
      const result: SuggestionDraft = evidence
        ? await draft(gateway, { rule, evidence, brand, signal })
        : { kind: 'failed', code: 'page_unavailable' };
      signal?.throwIfAborted();
      await settleSuggestion(db, task, { row, draft: result });
    };
    const drafted = (concurrency: number) =>
      pooled(
        pending,
        (row) =>
          draftRow(row).catch((error: unknown) => {
            if (error instanceof ApiError && error.code && BATCH_STOPS.has(error.code))
              halt.stop ??= error.code;
            else halt.failure ??= { error };
          }),
        {
          concurrency,
          done: () => signal?.aborted === true || halt.stop !== null || halt.failure !== null,
        },
      );
    await drafted(P.draft_concurrency);
    if (halt.stop && !halt.failure && P.draft_concurrency > 1) {
      halt.stop = null;
      await drafted(1);
    }
    signal?.throwIfAborted();
    if (halt.failure) throw halt.failure.error;
    if (halt.stop) await failPendingSuggestions(db, task, halt.stop);
  };
}

export async function compensateMetaSuggestions(db: Database, task: QueueTask) {
  await failPendingSuggestions(db, task, 'task_failed');
}
