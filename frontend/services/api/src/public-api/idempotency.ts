import { createHash, randomUUID } from 'node:crypto';

import type { Context } from 'hono';
import { z } from 'zod';

import { budget, budgetReached, countUse } from '../abuse/usage.ts';
import { policy } from '../config.ts';
import type { AppEnv } from '../context.ts';
import { patientXactLock } from '../db/advisory-lock.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { deleteInBatches } from '../db/batches.ts';
import { ApiError } from '../errors.ts';

const P = policy.public_api;
const CONFLICT = 'idempotency_conflict';
const OUTCOME_UNKNOWN = 'idempotency_outcome_unknown';
const FAILED_STATUS = 500;
const NO_CONTENT = 204;
const REPLAYED_HEADER = 'idempotent-replayed';
const STARTED_STATUS = 201;

const startedSchema = z.strictObject({ ids: z.array(z.uuid()) });

export const startHeaders = z.object({ 'Idempotency-Key': z.string().nullish() });

export type StartOnce = (
  start: (trx: Database) => Promise<readonly string[]>,
) => Promise<readonly string[]>;

async function requestHashOf(c: Context<AppEnv>): Promise<string> {
  return createHash('sha256')
    .update(`${c.req.method} ${c.req.path}\n`)
    .update(await c.req.text())
    .digest('hex');
}

function requireKeyLength(key: string) {
  if (key.length > P.idempotency.key_max_chars)
    throw new ApiError(422, 'Idempotency-Key is too long');
}

const otherRequest = () =>
  new ApiError(409, 'This Idempotency-Key was used with a different request', { code: CONFLICT });

export function startOnce(db: Database, c: Context<AppEnv>): StartOnce {
  const key = c.req.header('idempotency-key')?.trim() ?? '';
  if (!key) return (start) => inTransaction(db, start);
  requireKeyLength(key);
  const sender = { workspace_id: c.get('workspace').workspaceId, user_id: c.get('user').id };
  return async (start) => {
    const requestHash = await requestHashOf(c);
    return inTransaction(db, async (trx) => {
      await patientXactLock(trx, `start:${sender.workspace_id}:${sender.user_id}:${key}`);
      const prior = await trx
        .selectFrom('api_idempotency')
        .select(['request_hash', 'response_body'])
        .where('workspace_id', '=', sender.workspace_id)
        .where('user_id', '=', sender.user_id)
        .where('idempotency_key', '=', key)
        .executeTakeFirst();
      if (prior) {
        if (prior.request_hash !== requestHash) throw otherRequest();
        return startedSchema.parse(prior.response_body).ids;
      }
      const ids = await start(trx);
      await trx
        .insertInto('api_idempotency')
        .values({
          id: randomUUID(),
          ...sender,
          idempotency_key: key,
          request_hash: requestHash,
          status_code: STARTED_STATUS,
          response_body: JSON.stringify({ ids }),
          created_at: new Date(),
        })
        .execute();
      return ids;
    });
  };
}

export async function startOne(
  db: Database,
  c: Context<AppEnv>,
  start: (trx: Database) => Promise<{ id: string }>,
): Promise<string> {
  const [id] = await startOnce(db, c)(async (trx) => [(await start(trx)).id]);
  if (id === undefined) throw new Error('A saved start holds no id');
  return id;
}

export async function withIdempotency(
  db: Database,
  c: Context<AppEnv>,
  run: () => Promise<Response>,
): Promise<Response> {
  const apiKey = c.get('apiKey');
  const key = c.req.header('idempotency-key')?.trim() ?? '';
  if (apiKey === undefined)
    throw new Error('Idempotent public writes run after key authentication');
  if (!key) throw new ApiError(422, 'An Idempotency-Key header is required');
  requireKeyLength(key);
  const requestHash = await requestHashOf(c);
  const workspaceId = c.get('workspace').workspaceId;
  const claimed = await db
    .insertInto('api_idempotency')
    .values({
      id: randomUUID(),
      workspace_id: workspaceId,
      api_key_id: apiKey.id,
      idempotency_key: key,
      request_hash: requestHash,
      status_code: null,
      response_body: null,
      created_at: new Date(),
    })
    .onConflict((conflict) => conflict.constraint('uq_api_idempotency_key').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (claimed === undefined) return replay(db, apiKey.id, key, requestHash);
  const release = () => db.deleteFrom('api_idempotency').where('id', '=', claimed.id).execute();
  const record = (statusCode: number, body: string | null) =>
    db
      .updateTable('api_idempotency')
      .set({ status_code: statusCode, response_body: body })
      .where('id', '=', claimed.id)
      .execute();
  let response: Response;
  try {
    response = await run();
  } catch (error) {
    if (error instanceof ApiError && error.status < 500) await release();
    else await record(FAILED_STATUS, null);
    throw error;
  }
  if (response.status < 200 || response.status >= 300) {
    if (response.status < 500) await release();
    else await record(FAILED_STATUS, null);
    return response;
  }
  const text = await response.clone().text();
  await record(response.status, (await mayStore(db, workspaceId, text)) ? text : null);
  return response;
}

async function mayStore(db: Database, workspaceId: string, text: string): Promise<boolean> {
  if (!text) return false;
  const stored = budget('public_api_stored_responses');
  if (await budgetReached(db, stored, workspaceId)) return false;
  await countUse(db, stored, workspaceId, { amount: Math.ceil(Buffer.byteLength(text) / 1024) });
  return true;
}

function outcomeUnknown(): ApiError {
  return new ApiError(
    409,
    'The earlier request with this Idempotency-Key failed and may have taken effect; check the resource before sending it again with a new key',
    { code: OUTCOME_UNKNOWN, retryable: false },
  );
}

async function replay(
  db: Database,
  apiKeyId: string,
  key: string,
  requestHash: string,
): Promise<Response> {
  const prior = await db
    .selectFrom('api_idempotency')
    .select(['request_hash', 'status_code', 'response_body', 'created_at'])
    .where('api_key_id', '=', apiKeyId)
    .where('idempotency_key', '=', key)
    .executeTakeFirst();
  if (prior === undefined)
    throw new ApiError(409, 'The earlier request with this Idempotency-Key just failed; retry', {
      code: CONFLICT,
      retryable: true,
    });
  if (prior.request_hash !== requestHash) throw otherRequest();
  if (prior.status_code === null) {
    const ageMs = Date.now() - prior.created_at.getTime();
    if (ageMs > P.idempotency.in_progress_max_seconds * 1000) throw outcomeUnknown();
    throw new ApiError(409, 'A request with this Idempotency-Key is still in progress', {
      code: CONFLICT,
      retryable: true,
    });
  }
  if (prior.status_code >= FAILED_STATUS) throw outcomeUnknown();
  const headers = { [REPLAYED_HEADER]: 'true' };
  if (prior.response_body === null && prior.status_code !== NO_CONTENT)
    throw new ApiError(
      409,
      'The earlier request with this Idempotency-Key succeeded, but its response was not kept; read the resource instead of sending the request again',
      { code: CONFLICT, retryable: false },
    );
  if (prior.response_body === null)
    return new Response(null, { status: prior.status_code, headers });
  return Response.json(prior.response_body, { status: prior.status_code, headers });
}

export function purgeApiIdempotency(
  db: Database,
  now: Date,
  canAdmit?: () => boolean,
): Promise<number> {
  const cutoff = new Date(now.getTime() - P.idempotency.retention_hours * 3600 * 1000);
  return deleteInBatches(db, {
    size: P.idempotency.purge_batch,
    canAdmit,
    pick: (trx) =>
      trx
        .selectFrom('api_idempotency')
        .select('id')
        .where('created_at', '<', cutoff)
        .orderBy('created_at'),
    remove: (trx, ids) => trx.deleteFrom('api_idempotency').where('id', 'in', ids),
  });
}
