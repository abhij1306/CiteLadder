import { AsyncLocalStorage } from 'node:async_hooks';
import { Worker } from 'node:worker_threads';
import { policy } from '../../config.ts';
import { resolveSettingSpec } from '../../config/settings.ts';
import { errorOf } from '../../errors.ts';
import { isWorkerOutOfMemory } from '../../workers/compute-thread.ts';
import {
  SitemapParseError,
  SitemapTooLargeError,
  type parseSitemap,
  type SitemapLimits,
} from '../../web-evidence/sitemaps.ts';
import type { CatalogInput, StoreNamesInput } from '../../commerce/catalog-sources.ts';
import type { PageReading } from '../../page-documents/markdown.ts';
import type { PageEvidence } from '../../projects/html-evidence.ts';
import type { assessPage } from '../../source-pages/assessment.ts';
import type { ExtractedPage } from '../../source-pages/extract.ts';
import { MarkupLimitError } from '../../web-evidence/html.ts';
import type { RobotsSample, SamplePolicy } from '../crawler-policy.ts';
import type { analyzePage, PageContext } from './analyze-page.ts';
import type { Delivery, factSettings } from './facts.ts';
import type { Facts } from './read-facts.ts';
import { ThreadShares } from './thread-shares.ts';

export type Interpretation =
  | {
      kind: 'extract';
      body: Uint8Array;
      delivery: Delivery;
      settings: ReturnType<typeof factSettings>;
    }
  | { kind: 'analyze'; facts: Facts; context: PageContext }
  | { kind: 'sitemap'; body: Uint8Array; contentType: string; limits: SitemapLimits }
  | { kind: 'page_evidence'; body: Uint8Array; url: string }
  | { kind: 'page_document'; body: Uint8Array; page: { finalUrl: string; charset?: string } }
  | { kind: 'source_page'; body: Uint8Array; charset?: string; configuration: unknown }
  | ({ kind: 'catalog' } & (CatalogInput | StoreNamesInput))
  | { kind: 'shopify_page'; body: string }
  | { kind: 'crawler_policies'; sample: RobotsSample };

export type SitemapParse =
  | { kind: 'parsed'; document: ReturnType<typeof parseSitemap> }
  | { kind: 'invalid'; reason: string }
  | { kind: 'too_large'; reason: string };

type Service = 'interactive' | 'prompt' | 'batch';
type Pending = {
  input: Interpretation;
  owner: string;
  service: Service;
  waiting?: NodeJS.Timeout;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};
type Running = { id: number; job: Pending; timer: NodeJS.Timeout; startedAt: number };
type Slot = { worker: Worker; queue: Pending[]; running?: Running };
type Reply = { id: number; result?: unknown; error?: string; overLimit?: boolean };

const slots: Slot[] = [];
let nextId = 0;

const settings = policy.site_health.settings;
const poolSize = () =>
  Math.max(1, Number(resolveSettingSpec(settings.interpretation_worker_threads, process.env)));
const memoryMb = () =>
  Number(resolveSettingSpec(settings.interpretation_worker_max_old_generation_mb, process.env));
const SERVICES: Readonly<Record<Interpretation['kind'], Service>> = {
  extract: 'batch',
  analyze: 'batch',
  sitemap: 'batch',
  catalog: 'batch',
  crawler_policies: 'batch',
  source_page: 'prompt',
  page_evidence: 'interactive',
  page_document: 'interactive',
  shopify_page: 'interactive',
};
const limitOf = (
  name:
    | 'interactive_interpretation_max_waiting'
    | 'interactive_interpretation_max_waiting_per_workspace',
) => Number(resolveSettingSpec(settings[name], process.env));
const limitMs = (
  name:
    | 'interactive_interpretation_timeout_seconds'
    | 'interactive_interpretation_wait_seconds'
    | 'interpretation_job_timeout_seconds',
) => Number(resolveSettingSpec(settings[name], process.env)) * 1000;
const jobTimeoutMs = (service: Service) =>
  service === 'batch'
    ? limitMs('interpretation_job_timeout_seconds')
    : limitMs('interactive_interpretation_timeout_seconds');

export class InterpretationTimeoutError extends Error {
  constructor() {
    super('Page interpretation exceeded its time limit');
    this.name = 'InterpretationTimeoutError';
  }
}
class InterpretationBusyError extends Error {
  constructor() {
    super('Page interpretation did not start in time');
    this.name = 'InterpretationBusyError';
  }
}

export type InterpretationLimit = 'too_complex' | 'timeout' | 'out_of_memory' | 'busy';
export function interpretationLimit(error: unknown): InterpretationLimit | null {
  if (error instanceof MarkupLimitError) return 'too_complex';
  if (error instanceof InterpretationTimeoutError) return 'timeout';
  if (error instanceof InterpretationBusyError) return 'busy';
  return isWorkerOutOfMemory(error) ? 'out_of_memory' : null;
}
export const isInterpretationLimit = (error: unknown) => interpretationLimit(error) !== null;

const workspaces = new AsyncLocalStorage<string>();
export const interpretingFor = <T>(workspaceId: string, run: () => T) =>
  workspaces.run(workspaceId, run);

const shares = new ThreadShares();

function next(queue: Pending[]) {
  const interactive = queue.filter(({ service }) => service === 'interactive');
  const job = shares.next(interactive.length ? interactive : queue);
  if (job) queue.splice(queue.indexOf(job), 1);
  return job;
}

function advance(slot: Slot) {
  if (slot.running) return;
  const job = next(slot.queue);
  if (!job) {
    slot.worker.unref();
    return;
  }
  clearTimeout(job.waiting);
  const id = nextId++;
  const timer = setTimeout(() => expire(slot, id), jobTimeoutMs(job.service));
  slot.running = { id, job, timer, startedAt: performance.now() };
  slot.worker.ref();
  slot.worker.postMessage({ id, input: job.input });
}

function finish(slot: Slot) {
  if (!slot.running) return;
  const { job, timer, startedAt } = slot.running;
  clearTimeout(timer);
  slot.running = undefined;
  const waiting = [...new Set([slot, ...slots])].flatMap(({ queue }) => queue);
  shares.charge(job.owner, performance.now() - startedAt, waiting);
  return job;
}

function retire(slot: Slot, error: Error) {
  const index = slots.indexOf(slot);
  if (index < 0) return;
  slots.splice(index, 1);
  finish(slot)?.reject(error);
  for (const waiting of slot.queue.splice(0)) post(waiting);
}

function expire(slot: Slot, id: number) {
  if (slot.running?.id !== id) return;
  retire(slot, new InterpretationTimeoutError());
  void slot.worker.terminate();
}

function start(): Slot {
  const worker = new Worker(new URL('./interpret-worker.ts', import.meta.url), {
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: memoryMb() },
  });
  const slot: Slot = { worker, queue: [] };
  worker.on('message', ({ id, result, error, overLimit }: Reply) => {
    if (slot.running?.id !== id) return;
    const job = finish(slot);
    advance(slot);
    if (overLimit) job?.reject(new MarkupLimitError());
    else if (error === undefined) job?.resolve(result);
    else job?.reject(new Error(error));
  });
  worker.on('error', (error: unknown) => retire(slot, errorOf(error)));
  worker.on('exit', (code) => retire(slot, new Error(`Page interpretation exited (${code})`)));
  slots.push(slot);
  return slot;
}

function slot(): Slot {
  const idle = slots.find((candidate) => !candidate.running);
  if (idle) return idle;
  const [first, ...rest] = slots;
  if (!first || slots.length < poolSize()) return start();
  return rest.reduce(
    (best, candidate) => (candidate.queue.length < best.queue.length ? candidate : best),
    first,
  );
}

function post(job: Pending) {
  const target = slot();
  target.queue.push(job);
  advance(target);
}

function giveUp(job: Pending) {
  for (const { queue } of slots) {
    const index = queue.indexOf(job);
    if (index < 0) continue;
    queue.splice(index, 1);
    job.reject(new InterpretationBusyError());
  }
}

function isOverfull(owner: string) {
  const waiting = slots.flatMap(({ queue }) =>
    queue.filter(({ service }) => service === 'interactive'),
  );
  const own = waiting.filter((job) => job.owner === owner);
  return (
    waiting.length >= limitOf('interactive_interpretation_max_waiting') ||
    own.length >= limitOf('interactive_interpretation_max_waiting_per_workspace')
  );
}

function interpret<T>(input: Interpretation, service = SERVICES[input.kind]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const job: Pending = {
      input,
      owner: workspaces.getStore() ?? input.kind,
      service,
      resolve: resolve as (value: unknown) => void,
      reject,
    };
    if (service === 'interactive' && isOverfull(job.owner)) {
      reject(new InterpretationBusyError());
      return;
    }
    if (service === 'interactive')
      job.waiting = setTimeout(
        () => giveUp(job),
        limitMs('interactive_interpretation_wait_seconds'),
      );
    post(job);
  });
}

export const extractFactsAsync = (
  body: Uint8Array,
  delivery: Delivery,
  settings: ReturnType<typeof factSettings>,
) => interpret<Facts>({ kind: 'extract', body, delivery, settings });

export const analyzePageAsync = (facts: Facts, context: PageContext) =>
  interpret<ReturnType<typeof analyzePage>>({ kind: 'analyze', facts, context });

export const interactiveFactsAsync = (
  page: Omit<Extract<Interpretation, { kind: 'extract' }>, 'kind'>,
) => interpret<Facts>({ kind: 'extract', ...page }, 'interactive');

export const interactiveAnalysisAsync = (facts: Facts, context: PageContext) =>
  interpret<ReturnType<typeof analyzePage>>({ kind: 'analyze', facts, context }, 'interactive');

export async function parseSitemapAsync(body: Buffer, contentType: string, limits: SitemapLimits) {
  const reply = await interpret<SitemapParse>({ kind: 'sitemap', body, contentType, limits }).catch(
    (error: unknown) => {
      if (isWorkerOutOfMemory(error))
        throw new SitemapTooLargeError('Sitemap exceeded the parse memory limit');
      throw error;
    },
  );
  switch (reply.kind) {
    case 'parsed':
      return reply.document;
    case 'invalid':
      throw new SitemapParseError(reply.reason);
    case 'too_large':
      throw new SitemapTooLargeError(reply.reason);
    default:
      return reply satisfies never;
  }
}

export const pageEvidenceAsync = (body: Buffer, url: string) =>
  interpret<PageEvidence>({ kind: 'page_evidence', body, url });

export const readPageDocumentAsync = (
  body: Buffer,
  { finalUrl, charset }: { finalUrl: string; charset?: string },
) => interpret<PageReading>({ kind: 'page_document', body, page: { finalUrl, charset } });

export const readSourcePageAsync = (
  page: { body: Buffer; charset?: string },
  configuration: unknown,
) =>
  interpret<{ extracted: ExtractedPage; assessment: ReturnType<typeof assessPage> }>({
    kind: 'source_page',
    body: page.body,
    charset: page.charset,
    configuration,
  });

export const readCatalogAsync = <Read>(input: CatalogInput | StoreNamesInput) =>
  interpret<Read>({ kind: 'catalog', ...input });

export const shopifyProductCountAsync = (body: string) =>
  interpret<number | null>({ kind: 'shopify_page', body });

export async function crawlerPoliciesAsync(sample: RobotsSample) {
  try {
    return await interpret<Record<string, SamplePolicy>>({ kind: 'crawler_policies', sample });
  } catch (error) {
    if (isInterpretationLimit(error)) return {};
    throw error;
  }
}
