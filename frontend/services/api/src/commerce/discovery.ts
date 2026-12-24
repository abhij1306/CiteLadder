import { randomUUID } from 'node:crypto';
import { competitorDiscoveryRequestSchema } from '@citeladder/contracts/commerce-requests';
import { commerceTargetSchema } from '@citeladder/contracts/commerce-suite';
import { z } from 'zod';
import { budget, spendBudget } from '../abuse/usage.ts';
import { policy } from '../config.ts';
import { resolveSettingSpec } from '../config/settings.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { meterFor } from '../models/metering.ts';
import { jsonObject } from '../db/json.ts';
import { enqueueTask } from '../queue/enqueue.ts';
import type { QueueTask } from '../queue/task-queue.ts';
import { taskProject, TerminalExecutorError, type Executor } from '../queue/executor.ts';
import {
  PageAcquirer,
  acquisitionSettings,
  authorizeAcquisition,
} from '../web-evidence/acquisition.ts';
import type { NimbleClient } from '../web-evidence/nimble-client.ts';
import { pageExtract, type ExtractPages } from '../web-evidence/page-extract.ts';
import { FetchError, fetchWebsite, type FetchedPage, type WebsiteFetcher } from '../safe-fetch.ts';
import { isInterpretationLimit } from '../site-health/analysis/off-thread.ts';
import { failureFacts, getLogger } from '../logging.ts';
import { commerceMissing, type CommerceScope } from './reads.ts';
import { lockCatalog } from './catalog-store.ts';
import {
  competitorSearch,
  type CompetitorSearch,
  type SearchOutcome,
} from './discovery-provider.ts';
import {
  contextText,
  discoveryQuery,
  exclusion,
  ownedHosts,
  prepareResults,
  searchableName,
  verifyPage,
} from './discovery-validation.ts';
import { fitsIndexKey } from '../db/index-key.ts';
import { boundedText } from './shelf-parsing.ts';

const p = policy.commerce.discovery;
const logger = getLogger('commerce.discovery');
export const discoveryInput = competitorDiscoveryRequestSchema;
const payloadSchema = z.object({
  target: commerceTargetSchema,
  target_context: z.record(z.string(), z.unknown()),
  locale: z.string().default(''),
});

async function targetContext(
  db: Database,
  scope: CommerceScope,
  target: z.infer<typeof commerceTargetSchema>,
  executing = false,
) {
  const table = target.kind === 'product' ? 'commerce_products' : 'commerce_categories';
  const row = await db
    .selectFrom(table)
    .selectAll()
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', target.id)
    .executeTakeFirst();
  if (!row || ('lifecycle_state' in row && row.lifecycle_state !== 'active')) {
    if (executing) throw new TerminalExecutorError(p.target_missing_error);
    commerceMissing('Commerce target not found');
  }
  return {
    name: row.name,
    ...('attributes' in row
      ? {
          attributes: jsonObject(row.attributes, 'product attributes'),
          price: row.price === null ? null : Number(row.price),
          currency: row.currency,
        }
      : {}),
  };
}

export function enqueueDiscoveries(
  db: Database,
  scope: CommerceScope,
  input: z.infer<typeof discoveryInput>,
) {
  return inTransaction(db, async (trx) => {
    await lockCatalog(trx, scope);
    const project = await trx
      .selectFrom('projects')
      .selectAll()
      .where('id', '=', scope.projectId)
      .where('workspace_id', '=', scope.workspaceId)
      .executeTakeFirst();
    if (!project) commerceMissing('Project not found');
    const runId = randomUUID(),
      locale = [project.language_code, project.country_code].filter(Boolean).join('-');
    const targetKey = (target: z.infer<typeof commerceTargetSchema>) =>
      `${target.kind}:${target.id.toLowerCase()}`;
    const targets = new Map(input.targets.map((target) => [targetKey(target), target]));
    await spendBudget(trx, budget('commerce_discovery', process.env), scope.workspaceId, {
      amount: targets.size,
    });
    const ids = new Map(
      await Promise.all(
        [...targets].map(async ([key, target]) => {
          const context = await targetContext(trx, scope, target);
          const id =
            (await enqueueTask(trx, {
              ...scope,
              kind: 'commerce_competitor_discovery',
              payload: { target, target_context: context, locale, run_id: runId },
              keyParts: [],
              idempotencyKey: `commerce:competitors:${runId}:${key}`,
            })) ?? undefined;
          if (!id) throw new Error('Competitor discovery task was not persisted');
          return [key, id] as const;
        }),
      ),
    );
    return { task_ids: input.targets.map((target) => ids.get(targetKey(target))!) };
  });
}

type Prepared = ReturnType<typeof prepareResults>;
const botBlocked = (page: FetchedPage) => p.provider_fallback_statuses.includes(page.status);
const unreachable = (error: unknown) =>
  !(error instanceof FetchError || isInterpretationLimit(error));
function unverified(error: unknown) {
  logger.info('commerce_candidate_verify_failed', failureFacts(error));
  return false;
}
async function validate(
  db: Database,
  items: Prepared,
  target: { kind: 'category' | 'product'; owned: string[] },
  fetching: { fetcher?: WebsiteFetcher; extractPages: ExtractPages; signal?: AbortSignal },
) {
  const { kind, owned } = target;
  const { fetcher, extractPages, signal } = fetching;
  const boundedFetcher: WebsiteFetcher = (url, options) => {
    const timeout = AbortSignal.timeout(p.verify_timeout_seconds * 1000);
    return (fetcher ?? fetchWebsite)(url, {
      ...options,
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
  };
  const acquirer = new PageAcquirer(
    (url) => authorizeAcquisition(db, url),
    boundedFetcher,
    acquisitionSettings(),
    p.verify_host_delay_seconds,
  );
  const spec = policy.site_health.settings;
  const setting = (name: keyof typeof spec) => Number(resolveSettingSpec(spec[name], process.env));
  const candidates = items.flatMap((item) =>
    !item.validation_outcome && item.canonical ? [item.canonical] : [],
  );
  let next = 0;
  const verified = new Set<string>();
  const attempted = new Set<string>();
  const fallback: string[] = [];
  await Promise.all(
    Array.from({ length: Math.min(p.verify_concurrency, candidates.length) }, async () => {
      while (next < candidates.length && verified.size < p.result_limit) {
        const candidate = candidates[next++]!;
        attempted.add(candidate);
        const startedAt = performance.now();
        try {
          const page = await /* NOSONAR */ acquirer.fetch(candidate, {
            maxBytes: setting('max_response_wire_bytes'),
            maxDecodedBytes: setting('max_response_decoded_bytes'),
            timeoutSeconds: p.verify_timeout_seconds,
            redirects: setting('max_redirects'),
            contentTypes: ['text/html'],
            signal: AbortSignal.timeout(p.verify_timeout_seconds * 1000),
            admit: (url) => {
              if (exclusion(url.href, '', owned)) throw new FetchError('excluded_destination');
            },
          });
          if (await verifyPage(page, kind, owned)) verified.add(candidate);
          else if (botBlocked(page)) fallback.push(candidate);
        } catch (error) {
          if (unreachable(error)) fallback.push(candidate);
          logger.info('commerce_candidate_verify_failed', {
            ...failureFacts(error),
            elapsed_ms: Math.round(performance.now() - startedAt),
          });
        }
      }
    }),
  );
  if (fallback.length && verified.size < p.result_limit) {
    const pages = await extractPages(fallback, {
      maxBytes: setting('max_response_decoded_bytes'),
      signal,
    });
    for (const url of fallback) {
      const result = pages.get(url);
      if (verified.size >= p.result_limit) break;
      if (result?.kind !== 'page') continue;
      const accepted = await verifyPage(result.page, kind, owned).catch(unverified); // NOSONAR
      if (accepted) verified.add(url);
    }
  }
  let accepted = 0;
  return items.map((item) => {
    let verdict = item.validation_outcome;
    if (!verdict) {
      if (!attempted.has(item.canonical!)) verdict = 'excluded_limit';
      else if (!verified.has(item.canonical!)) verdict = 'excluded_unavailable';
      else verdict = accepted++ < p.result_limit ? 'accepted' : 'excluded_limit';
    }
    return { ...item, validation_outcome: verdict };
  });
}

async function publish(
  db: Database,
  task: QueueTask,
  projectId: string,
  payload: z.infer<typeof payloadSchema>,
  query: string,
  outcome: SearchOutcome,
  items: Prepared,
) {
  const trx = db;
  await lockCatalog(trx, { workspaceId: task.workspace_id, projectId });
  await targetContext(trx, { workspaceId: task.workspace_id, projectId }, payload.target, true);
  const currentOwned = await ownedHosts(trx, { workspaceId: task.workspace_id, projectId });
  items = items.map((item) => ({
    ...item,
    validation_outcome:
      item.validation_outcome === 'accepted' && item.canonical
        ? exclusion(item.canonical, item.title, currentOwned) || item.validation_outcome
        : item.validation_outcome,
  }));
  const attemptId = randomUUID(),
    now = new Date();
  await trx
    .insertInto('commerce_competitor_attempts')
    .values({
      id: attemptId,
      workspace_id: task.workspace_id,
      project_id: projectId,
      task_id: task.id,
      target_kind: payload.target.kind,
      target_id: payload.target.id,
      attempt_number: task.attempt_count + 1,
      query,
      locale: payload.locale,
      status: outcome.status,
      error_code: outcome.errorCode,
      provider_version: outcome.providerVersion ?? p.provider_version,
      validator_version: p.validator_version,
      created_at: now,
      result_payload: JSON.stringify(
        items.map((item) => ({
          url: boundedText(item.url, 2048),
          title: boundedText(item.title, 512),
          content: boundedText(item.content, p.snippet_chars),
          validation_outcome: item.validation_outcome,
          source_id: item.source_id,
          processing_version: item.processing_version,
          provider: item.provider,
        })),
      ),
    })
    .execute();
  const survivors = items.filter(
    (item) =>
      item.validation_outcome === 'accepted' && item.canonical && fitsIndexKey(item.canonical),
  );
  if (survivors.length)
    await trx
      .insertInto('commerce_competitor_candidates')
      .values(
        survivors.map((item) => ({
          id: randomUUID(),
          workspace_id: task.workspace_id,
          project_id: projectId,
          attempt_id: attemptId,
          target_kind: payload.target.kind,
          target_id: payload.target.id,
          canonical_url: item.canonical!,
          product_name: boundedText(item.title, 512),
          brand_name: '',
          evidence: JSON.stringify({
            search_excerpt: boundedText(item.content, p.snippet_chars),
            extractor_version: policy.site_health.versions.extractor,
            classifier_version: policy.site_health.page_analysis.classification.version,
            source_id: item.source_id,
            processing_version: item.processing_version,
            provider: item.provider,
          }),
          source_kind: 'provider',
          state: 'pending',
          decision_at: null,
          created_at: now,
        })),
      )
      .onConflict((conflict) =>
        conflict
          .columns(['project_id', 'target_kind', 'target_id', 'canonical_url'])
          .where('canonical_url', '<>', '')
          .doNothing(),
      )
      .execute();
}

export function competitorDiscovery(
  options: {
    search?: CompetitorSearch;
    fetcher?: WebsiteFetcher;
    provider?: Partial<NimbleClient>;
    signal?: AbortSignal;
  } = {},
): Executor {
  return async (task, { db, checkCancelled }) => {
    const projectId = await taskProject(db, task),
      payload = payloadSchema.parse(task.payload);
    await targetContext(db, { workspaceId: task.workspace_id, projectId }, payload.target, true);
    const context = payload.target_context;
    if (!searchableName(contextText(context.name)))
      throw new TerminalExecutorError('unusable_target', 'Commerce target name is not searchable');
    const query = discoveryQuery(payload.target, context);
    const owned = await ownedHosts(db, { workspaceId: task.workspace_id, projectId });
    await checkCancelled('competitor search');
    const meter = meterFor(db, task.workspace_id);
    const outcome = await (options.search ?? competitorSearch())(query, payload.locale, meter);
    await checkCancelled('competitor verification');
    const extractPages = pageExtract({
      authorize: (url) => authorizeAcquisition(db, url),
      meter,
      feature: 'commerce_competitor_discovery',
      ...options.provider,
    });
    const items = await validate(
      db,
      prepareResults(outcome.results, owned),
      { kind: payload.target.kind, owned },
      { fetcher: options.fetcher, extractPages, signal: options.signal },
    );
    let error: Error | null = null;
    if (outcome.retry) error = new Error('Competitor discovery provider failed');
    else if (outcome.status === 'unavailable') error = new TerminalExecutorError(outcome.errorCode);
    return {
      error,
      persist: (trx) => publish(trx, task, projectId, payload, query, outcome, items),
    };
  };
}
