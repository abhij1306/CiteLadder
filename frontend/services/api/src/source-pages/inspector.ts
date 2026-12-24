import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import { parseUuid } from '../http/uuid.ts';
import type { QueueTask } from '../queue/task-queue.ts';
import { announceEvidence } from '../opportunities/evidence-announcement.ts';
import {
  TaskCancelledError,
  taskProject,
  payloadString,
  type Executor,
} from '../queue/executor.ts';
import { getLogger } from '../logging.ts';
import { meterFor } from '../models/metering.ts';
import type { FetchedPage } from '../safe-fetch.ts';
import {
  interpretationLimit,
  readSourcePageAsync,
  type InterpretationLimit,
} from '../site-health/analysis/off-thread.ts';
import { authorizeAcquisition } from '../web-evidence/acquisition.ts';
import type { NimbleClient } from '../web-evidence/nimble-client.ts';
import {
  pageExtract,
  type ExtractOutcome,
  type ProviderFetch,
} from '../web-evidence/page-extract.ts';
import { pageIdentity } from './identity.ts';
import { claimPages, spendRedirect, type SourceScope } from './admission.ts';
import { recordInspection, type FetchOutcome } from './persistence.ts';
import { projectRoster } from './reading.ts';
import { syncCitedPages, syncPages, resolveCitation } from './sync.ts';
import { refreshDifferentiation } from './differentiation.ts';
import { fenceInspectionTask } from './task-fence.ts';
import { frozenSettings } from '../audits/audit-row.ts';

const p = policy.source_pages;
const logger = getLogger('app.workers.source_pages');
function auditId(task: QueueTask) {
  const id = parseUuid(payloadString(task, 'audit_id'));
  if (!id) throw new Error('Source-page inspection requires audit_id');
  return id;
}
async function auditScope(db: Database, task: QueueTask) {
  const projectId = await taskProject(db, task);
  const audit = await db
    .selectFrom('audits')
    .select(['id', frozenSettings()])
    .where('id', '=', auditId(task))
    .where('workspace_id', '=', task.workspace_id)
    .where('project_id', '=', projectId)
    .executeTakeFirst();
  if (!audit) throw new Error('Source-page inspection audit is unavailable');
  return { scope: { workspaceId: task.workspace_id, projectId }, audit };
}
async function handoff(
  db: Database,
  scope: SourceScope,
  audit: string,
  maxAttempts: number,
  task?: QueueTask,
) {
  await db.transaction().execute(async (trx) => {
    await fenceInspectionTask(trx, task);
    await announceEvidence(trx, scope, { kind: 'audit', id: audit }, { maxAttempts });
  });
}
export async function compensateInspection(db: Database, task: QueueTask) {
  const { scope, audit } = await auditScope(db, task);
  await handoff(db, scope, audit.id, task.max_attempts);
}
async function admitRedirects(
  context: Pick<Parameters<Executor>[1], 'db' | 'checkCancelled'> & {
    scope: SourceScope;
    task: QueueTask;
  },
  tokens: readonly string[],
) {
  const { db, scope, task, checkCancelled } = context;
  const admitted: string[] = [];
  for (const token of tokens) {
    await checkCancelled('redirect admission');
    const spent = await spendRedirect(db, scope, token, new Date(), task); // NOSONAR
    if (spent === 'exhausted') break;
    if (spent === 'charged') admitted.push(token);
  }
  return admitted;
}
function pageOutcome(url: string, result: FetchedPage, via: ProviderFetch | null): FetchOutcome {
  const ok = result.status >= 200 && result.status < 300;
  const readable = p.allowed_content_types.includes(
    result.contentType.split(';')[0]!.trim().toLowerCase(),
  );
  const response = {
    finalUrl: result.url,
    status: result.status,
    type: result.contentType,
    charset: result.charset ?? null,
    bytes: result.body.length,
    redirects: result.redirects ?? [],
    headers: result.headers ?? null,
  };
  if (ok && readable) return { outcome: 'inspected', requestedUrl: url, via, response };
  return {
    outcome: 'failed',
    requestedUrl: url,
    via,
    reason: ok ? 'non_html' : 'status_rejected',
    status: result.status,
    response,
  };
}
function fetchOutcome(url: string, result: ExtractOutcome): FetchOutcome {
  if (result.kind === 'page') return pageOutcome(url, result.page, result.via);
  return {
    outcome: result.kind,
    requestedUrl: url,
    via: result.via,
    reason: result.reason,
    status: result.status,
    response: null,
  };
}
const UNREAD = {
  too_complex: 'page_too_complex',
  timeout: 'page_read_timeout',
  out_of_memory: 'page_out_of_memory',
  busy: 'page_reader_busy',
} as const satisfies Record<InterpretationLimit, string>;
const unread = (fetched: FetchOutcome, limit: InterpretationLimit): FetchOutcome => ({
  ...fetched,
  outcome: 'failed',
  reason: UNREAD[limit],
  status: fetched.response?.status ?? null,
});
function overLimit(error: unknown) {
  const limit = interpretationLimit(error);
  if (limit) return limit;
  throw error;
}
export function sourcePageInspector(provider: Partial<NimbleClient> = {}): Executor {
  return async (task, context) => {
    const { db, checkCancelled } = context;
    const { scope, audit } = await auditScope(db, task);
    const configuration = record(audit.configuration);
    const roster = projectRoster(configuration);
    const extractPages = pageExtract({
      authorize: (url) => authorizeAcquisition(db, url),
      meter: meterFor(db, task.workspace_id),
      feature: 'source_page_inspection',
      ...provider,
    });
    const options = { maxBytes: p.max_decoded_bytes };
    await checkCancelled('source-page synchronization');
    const tokens = await syncPages(db, scope, audit.id, roster, new Date(), task);
    const admitted = await admitRedirects({ db, scope, task, checkCancelled }, tokens);
    const prefetched = new Map<string, ExtractOutcome>();
    const resolved = admitted.length
      ? await extractPages(admitted, options)
      : new Map<string, ExtractOutcome>();
    for (const [token, result] of resolved) {
      if (result.kind !== 'page') {
        logger.info('source_page_redirect_fetch_failed', {
          task_id: task.id,
          reason: result.reason,
        });
        continue;
      }
      const identity = pageIdentity(result.page.url);
      if (!identity) continue;
      await checkCancelled('citation resolution'); // NOSONAR
      await resolveCitation(db, scope, audit.id, token, result.page.url, task); // NOSONAR
      prefetched.set(identity.hash, result);
    }
    if (prefetched.size) {
      await checkCancelled('resolved source synchronization');
      await syncCitedPages(db, scope, audit.id, [...prefetched.keys()], new Date(), task);
    }
    const inspected: string[] = [];
    const persist = async (id: string, url: string, lease: Date | null, result: ExtractOutcome) => {
      await checkCancelled('source-page publication');
      try {
        const fetched = fetchOutcome(url, result);
        const read =
          fetched.outcome === 'inspected' && result.kind === 'page'
            ? await readSourcePageAsync(result.page, configuration).catch(overLimit)
            : null;
        const recorded = await recordInspection(db, task, {
          scope,
          pageId: id,
          lease,
          fetch: typeof read === 'string' ? unread(fetched, read) : fetched,
          auditId: audit.id,
          roster,
          ...(typeof read === 'string' ? null : read),
        });
        if (recorded) inspected.push(id);
      } catch (error) {
        if (error instanceof TaskCancelledError) throw error;
        logger.exception('source-page persistence failed', error, { source_page_id: id });
      }
    };
    for (const [hash, result] of prefetched) {
      const page = await db
        .selectFrom('source_pages')
        .select(['id', 'canonical_url'])
        .where('workspace_id', '=', scope.workspaceId)
        .where('project_id', '=', scope.projectId)
        .where('url_hash', '=', hash)
        .executeTakeFirst();
      if (page) await persist(page.id, page.canonical_url, null, result);
    }
    await checkCancelled('source-page admission');
    const claims = await claimPages(db, scope, new Date(), task);
    if (claims.length) {
      await checkCancelled('source-page acquisition');
      const results = await extractPages(
        claims.map((claim) => claim.url),
        options,
      );
      for (const claim of claims)
        await persist(claim.id, claim.url, claim.lease, results.get(claim.url)!); // NOSONAR
    }
    await checkCancelled('content differentiation');
    await refreshDifferentiation(db, scope, audit.id, inspected, task);
    await checkCancelled('Opportunity handoff');
    await handoff(db, scope, audit.id, task.max_attempts, task);
  };
}
