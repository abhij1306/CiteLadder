import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Database } from '../db/database.ts';
import { hash } from '../crypto-text.ts';
import { crawlLogs } from '../config/crawl-logs.ts';
import { projectLive } from '../projects/live.ts';
import { ApiError, notFound } from '../errors.ts';
import { recordSecurityEvent } from '../auth/security-events.ts';
import { lockAuthorizedWorkspace } from '../workspaces/service.ts';
import { lockCrawlState, enqueueRollup, type CrawlScope } from './state.ts';
import { insightsRefresh } from '../config/ai-traffic.ts';
import { enqueueCoalesced } from '../queue/enqueue.ts';
import { asApiErrorCode } from '@citeladder/contracts/error-codes';
import { crawlers } from '../config/crawlers.ts';
import { requirePubSubReader } from './gcp-client.ts';
import { crawlLogAvailabilitySchema } from '@citeladder/contracts/ai-traffic';
import { crawlSourceCreateRequestSchema } from '@citeladder/contracts/crawl-log-requests';

export const createSourceSchema = crawlSourceCreateRequestSchema
  .refine(
    (input) =>
      input.setup === 'aws_firehose'
        ? input.buffer_interval_seconds !== undefined &&
          input.collection_point === undefined &&
          input.sampling === undefined &&
          input.format === 'ndjson'
        : input.buffer_interval_seconds === undefined && input.declared_filtered === undefined,
    {
      message:
        'An Amazon Firehose source declares its buffer interval and filter only; other setups declare neither',
    },
  )
  .refine(
    (input) =>
      input.setup === 'gcp_pubsub_pull'
        ? input.subscription !== undefined &&
          input.collection_point === undefined &&
          input.sampling === undefined &&
          input.format === 'ndjson'
        : input.subscription === undefined && input.declared_sample_rate === undefined,
    {
      message:
        'A Google Cloud source declares its subscription and sample rate only; other setups declare neither',
    },
  );
const FIREHOSE_FILTERED = {
  kind: 'filtered',
  description: 'CiteLadder filter Lambda: recognized crawler requests only',
} as const;
const SETUPS = {
  cloudflare_worker: { preset: 'cloudflare_worker_template', kind: 'webhook' },
  cloudflare_logpush: { preset: 'cloudflare_logpush_http_requests', kind: 'webhook' },
  aws_firehose: { preset: 'cloudfront_v2_json', kind: 'webhook' },
  gcp_pubsub_pull: { preset: 'gcp_log_entry', kind: 'pull' },
  custom: { preset: 'custom_ndjson', kind: 'webhook' },
  upload: { preset: 'custom_ndjson', kind: 'upload' },
} as const satisfies Record<
  z.output<typeof createSourceSchema>['setup'],
  { preset: string; kind: string }
>;
type SourceKind = (typeof SETUPS)[keyof typeof SETUPS]['kind'];
const LIVE: readonly string[] = ['webhook', 'pull'] satisfies readonly SourceKind[];
export const isLiveKind = (kind: string) => LIVE.includes(kind);
const token = () => 'clw_' + randomBytes(32).toString('base64url');
const NONCE_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const nonce = () => [...randomBytes(26)].map((byte) => NONCE_ALPHABET[byte % 32]).join('');
function pullColumns(input: z.output<typeof createSourceSchema>) {
  if (input.setup !== 'gcp_pubsub_pull' || input.subscription === undefined)
    return {
      subscription: null,
      verification_nonce: null,
      filter_catalog_version: null,
      declared_sample_rate: null,
    };
  return {
    subscription: input.subscription,
    verification_nonce: nonce(),
    filter_catalog_version: crawlers.catalog_version,
    declared_sample_rate: String(input.declared_sample_rate ?? 1),
  };
}
function sourceSampling(
  input: z.output<typeof createSourceSchema>,
  defaults: (typeof crawlLogs.presets)[string],
) {
  if (input.declared_filtered) return FIREHOSE_FILTERED;
  const rate = input.declared_sample_rate ?? 1;
  if (input.setup === 'gcp_pubsub_pull' && rate < 1) return { kind: 'sampled', rate } as const;
  return input.sampling ?? defaults.sampling;
}
export type CrawlLogAvailability = z.infer<typeof crawlLogAvailabilitySchema>;
/** Collection is available unless the operator's global kill switch is off. */
export function crawlLogAvailability(): CrawlLogAvailability {
  return crawlLogs.ingestion_enabled ? 'available' : 'disabled';
}
export function requireCrawlLogs() {
  if (crawlLogAvailability() === 'disabled')
    throw new ApiError(409, 'Crawl log collection is paused', {
      code: asApiErrorCode('crawl_logs_disabled'),
    });
}
function memberOf(trx: Database, workspaceId: string, userId: string) {
  return trx
    .selectFrom('workspace_members')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('user_id', '=', userId)
    .executeTakeFirstOrThrow();
}
export async function createSource(
  db: Database,
  scope: CrawlScope,
  actorId: string,
  input: z.output<typeof createSourceSchema>,
) {
  let origin: URL;
  try {
    origin = new URL(input.origin);
  } catch {
    throw new ApiError(422, 'Invalid origin');
  }
  if (
    !['https:', 'http:'].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.port ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash
  )
    throw new ApiError(422, 'Use a site origin without a path or credentials');
  const host = origin.hostname.toLowerCase();
  const { preset, kind } = SETUPS[input.setup];
  const defaults = crawlLogs.presets[preset]!;
  const sampling = sourceSampling(input, defaults);
  if (kind === 'pull') requirePubSubReader();
  return await db.transaction().execute(async (trx) => {
    await lockAuthorizedWorkspace(trx, scope.workspaceId, actorId, 'manage_credentials');
    requireCrawlLogs();
    const project = await trx
      .selectFrom('projects')
      .select('website_url')
      .where('workspace_id', '=', scope.workspaceId)
      .where('id', '=', scope.projectId)
      .executeTakeFirst();
    if (!project) throw notFound('Project');
    const domains = await trx
      .selectFrom('owned_domains')
      .innerJoin('projects', 'projects.id', 'owned_domains.project_id')
      .select('owned_domains.domain')
      .where('projects.workspace_id', '=', scope.workspaceId)
      .where('projects.id', '=', scope.projectId)
      .execute();
    const hosts = [
      new URL(project.website_url).hostname,
      ...domains.map((d) => d.domain.toLowerCase()),
    ];
    if (!hosts.includes(host)) throw new ApiError(422, 'Host is outside the project scope');
    await lockCrawlState(trx, scope);
    const existing = await trx
      .selectFrom('crawl_log_sources')
      .select(['kind', 'host', 'status'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .execute();
    if (existing.filter((s) => s.status === 'active').length >= crawlLogs.max_sources_per_project)
      throw new ApiError(429, 'Source limit reached');
    if (
      isLiveKind(kind) &&
      existing.some((s) => s.host === host && isLiveKind(s.kind) && s.status === 'active')
    )
      throw new ApiError(409, 'An active live source already covers this host');
    const member = await memberOf(trx, scope.workspaceId, actorId);
    const secret = kind === 'webhook' ? token() : null;
    const id = randomUUID();
    await trx
      .insertInto('crawl_log_sources')
      .values({
        id,
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        kind,
        setup: input.setup,
        preset,
        format: input.format,
        collection_point:
          input.setup === 'upload'
            ? 'uploaded_file'
            : (input.collection_point ?? defaults.collection_point),
        sampling: JSON.stringify(sampling),
        origin: origin.origin,
        host,
        accepted_hosts: JSON.stringify([host]),
        token_hash: secret ? hash(secret) : null,
        token_prefix: secret?.slice(0, 12) ?? null,
        status: 'active',
        created_by_member_id: member.id,
        created_at: new Date(),
        revoked_at: null,
        last_processed_at: null,
        buffer_interval_seconds: input.buffer_interval_seconds ?? null,
        declared_filtered: input.declared_filtered ?? false,
        ...pullColumns(input),
      })
      .execute();
    await recordSecurityEvent(trx, 'crawl_log.create', actorId, scope.workspaceId, id);
    await enqueueCoalesced(trx, { ...insightsRefresh, ...scope });
    return { id, token: secret };
  });
}
export async function mutateSource(
  db: Database,
  scope: CrawlScope,
  actorId: string,
  id: string,
  action: 'rotate' | 'revoke',
) {
  return await db.transaction().execute(async (trx) => {
    await lockAuthorizedWorkspace(trx, scope.workspaceId, actorId, 'manage_credentials');
    await lockCrawlState(trx, scope);
    const source = await trx
      .selectFrom('crawl_log_sources')
      .selectAll()
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!source) throw notFound('Crawl log source');
    if (action === 'rotate' && (source.status !== 'active' || source.kind !== 'webhook'))
      throw new ApiError(409, 'Source cannot rotate');
    if (action === 'revoke' && source.status === 'revoked') return { id, token: null };
    const member = await memberOf(trx, scope.workspaceId, actorId);
    const secret = action === 'rotate' ? token() : null;
    await trx
      .updateTable('crawl_log_sources')
      .set(
        action === 'rotate'
          ? {
              token_hash: hash(secret!),
              token_prefix: secret!.slice(0, 12),
              created_by_member_id: member.id,
            }
          : { status: 'revoked', revoked_at: new Date() },
      )
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('id', '=', id)
      .execute();
    await recordSecurityEvent(
      trx,
      action === 'rotate' ? 'crawl_log.rotate' : 'crawl_log.revoke',
      actorId,
      scope.workspaceId,
      id,
    );
    if (action === 'revoke') await enqueueRollup(trx, scope, new Date());
    await enqueueCoalesced(trx, { ...insightsRefresh, ...scope });
    return { id, token: secret };
  });
}
export function findLivePullSource(db: Database, scope: CrawlScope, id: string) {
  return db
    .selectFrom('crawl_log_sources')
    .selectAll()
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', id)
    .where('kind', '=', 'pull')
    .where('status', '=', 'active')
    .where(projectLive('crawl_log_sources.project_id'))
    .executeTakeFirst();
}
export async function pullSourceFor(db: Database, scope: CrawlScope, id: string) {
  const source = await findLivePullSource(db, scope, id);
  if (source) return source;
  const exists = await db
    .selectFrom('crawl_log_sources')
    .select('id')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', id)
    .executeTakeFirst();
  if (!exists) throw notFound('Crawl log source');
  throw new ApiError(409, 'Only a live Google Cloud source has a subscription to check');
}
export async function confirmSinkFilter(
  db: Database,
  scope: CrawlScope,
  actorId: string,
  id: string,
) {
  return await db.transaction().execute(async (trx) => {
    await lockAuthorizedWorkspace(trx, scope.workspaceId, actorId, 'manage_credentials');
    await lockCrawlState(trx, scope);
    await pullSourceFor(trx, scope, id);
    const now = new Date();
    await trx
      .updateTable('crawl_log_sources')
      .set({ filter_catalog_version: crawlers.catalog_version, filter_confirmed_at: now })
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('id', '=', id)
      .execute();
    await enqueueRollup(trx, scope, now);
    return { id };
  });
}
export async function authorizeToken(db: Database, id: string, authorization: string | undefined) {
  const supplied = authorization?.startsWith('Bearer ') ? authorization.slice(7) : '';
  const source = await db
    .selectFrom('crawl_log_sources')
    .selectAll()
    .select(projectLive('crawl_log_sources.project_id').as('project_live'))
    .where('id', '=', id)
    .where('kind', '=', 'webhook')
    .executeTakeFirst();
  const expected = Buffer.from(source?.token_hash ?? hash('invalid'), 'hex');
  const actual = Buffer.from(hash(supplied), 'hex');
  if (!source || !supplied || !timingSafeEqual(actual, expected))
    throw new ApiError(401, 'Invalid crawl log token');
  if (source.status !== 'active' || !source.project_live)
    throw new ApiError(409, 'Crawl log source revoked');
  requireCrawlLogs();
  return source;
}
