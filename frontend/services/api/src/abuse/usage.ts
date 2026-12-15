/**
 * Durable fixed-window usage counters (`usage_windows`) keyed by a hashed,
 * case-folded subject.
 *
 * A request consumes its budget in its own committed transaction before the
 * work it guards starts, so a failed import still spends its attempt. Work that
 * is one database write with no network I/O (an MCP client registration) may
 * spend inside that write's transaction instead, so a refusal spends nothing.
 */
import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'kysely';

import { DAY_MS } from '../calendar-days.ts';
import type { Database } from '../db/database.ts';
import { ApiError } from '../errors.ts';
import { abuse, budgets, type BudgetName, type BudgetSubject } from '../config/abuse.ts';
import {
  resolveSettingSpec,
  resolveSpec,
  type SettingSource,
  type SettingSpec,
} from '../config/settings.ts';
import { getLogger } from '../logging.ts';
import { isDevelopmentWorkspace } from '../auth/development-account.ts';

export function activeJobRetrySeconds(source: SettingSource = process.env): number {
  return resolveSpec(
    'active_job_retry_after_seconds',
    abuse.active_job_retry_after_seconds,
    source,
  );
}

export type Budget = {
  subject: BudgetSubject;
  operation: string;
  limit: number;
  windowSeconds: number;
};

type FixedBudgetName = {
  [K in BudgetName]: (typeof budgets)[K] extends { limit: number; windowSeconds: number }
    ? K
    : never;
}[BudgetName];

export function budget(name: FixedBudgetName): Budget;
export function budget(name: BudgetName, settings: SettingSource): Budget;
export function budget(name: BudgetName, settings?: SettingSource): Budget {
  const entry: { limit: number | SettingSpec; windowSeconds: number | SettingSpec } = budgets[name];
  const value = (v: number | SettingSpec) => {
    if (typeof v === 'number') return v;
    if (!settings) throw new Error(`Budget ${name} needs the settings it resolves from`);
    return Number(resolveSettingSpec(v, settings));
  };
  return {
    subject: budgets[name].subject,
    operation: budgets[name].operation,
    limit: value(entry.limit),
    windowSeconds: value(entry.windowSeconds),
  };
}

export type BudgetState = { remaining: number; resetSeconds: number };

type Spend = { amount?: number; at?: Date; settings?: SettingSource };

export async function spendBudget(
  db: Database,
  budgetToSpend: Budget,
  subject: string,
  options: Spend = {},
): Promise<void> {
  await spendBudgetState(db, budgetToSpend, subject, options);
}

export async function spendBudgetState(
  db: Database,
  { subject: kind, ...limit }: Budget,
  subject: string,
  { amount = 1, at = new Date(), settings = process.env }: Spend = {},
): Promise<BudgetState> {
  if (kind === 'workspace' && (await isDevelopmentWorkspace(db, subject, settings))) {
    await addToWindow(db, kind, subject, { ...limit, amount }, at);
    return { remaining: limit.limit, resetSeconds: 0 };
  }
  return enforceSubjectRequest(db, kind, subject, { ...limit, amount }, at);
}

export async function countUse(
  db: Database,
  { subject: kind, operation, windowSeconds }: Budget,
  subject: string,
  { amount = 1, at = new Date() }: { amount?: number; at?: Date } = {},
): Promise<void> {
  await addToWindow(db, kind, subject, { operation, windowSeconds, amount }, at);
}

export async function budgetReached(
  db: Database,
  spent: Budget,
  subject: string,
  at: Date = new Date(),
): Promise<boolean> {
  return (await budgetUse(db, spent, subject, at)).used >= spent.limit;
}

export async function budgetUse(
  db: Database,
  { subject: kind, operation, windowSeconds }: Budget,
  subject: string,
  at: Date = new Date(),
): Promise<{ used: number; resetsAt: Date }> {
  const window = windowOf(windowSeconds, at);
  const row = await db
    .selectFrom('usage_windows')
    .select('count')
    .where('subject_kind', '=', kind)
    .where('subject_hash', '=', subjectHash(subject))
    .where('operation', '=', operation)
    .where('window_started_at', '=', window.started)
    .executeTakeFirst();
  return { used: row?.count ?? 0, resetsAt: window.expires };
}

export async function giveBackUse(
  db: Database,
  { subject: kind, operation, windowSeconds }: Budget,
  subject: string,
  spentAt: Date,
): Promise<void> {
  await db
    .updateTable('usage_windows')
    .set({ count: sql`count - 1`, updated_at: new Date() })
    .where('subject_kind', '=', kind)
    .where('subject_hash', '=', subjectHash(subject))
    .where('operation', '=', operation)
    .where('window_started_at', '=', windowOf(windowSeconds, spentAt).started)
    .where('count', '>', 0)
    .execute();
}

export async function releaseBudget(
  db: Database,
  name: BudgetName,
  subject: string,
): Promise<void> {
  const { subject: kind, operation } = budgets[name];
  await db
    .deleteFrom('usage_windows')
    .where('subject_kind', '=', kind)
    .where('subject_hash', '=', subjectHash(subject))
    .where('operation', '=', operation)
    .execute();
}

function subjectHash(subjectValue: string): string {
  return createHash('sha256').update(subjectValue.trim().toLowerCase()).digest('hex');
}

function windowOf(windowSeconds: number, now: Date) {
  const epoch = Math.floor(now.getTime() / 1000);
  const startedEpoch = epoch - (epoch % windowSeconds);
  return {
    started: new Date(startedEpoch * 1000),
    expires: new Date((startedEpoch + windowSeconds) * 1000),
  };
}

function secondsUntil(expires: Date, now: Date): number {
  return Math.max(1, Math.ceil((expires.getTime() - now.getTime()) / 1000));
}

function throttled(subjectKind: BudgetSubject, operation: string, expires: Date, now: Date) {
  getLogger('api.abuse').info('request.throttled', { operation, subject_kind: subjectKind });
  const retryAfter = secondsUntil(expires, now);
  const headers = { 'retry-after': String(retryAfter) };
  return subjectKind === 'workspace'
    ? new ApiError(429, 'Workspace usage limit exceeded', {
        code: 'workspace_usage_limit_exceeded',
        headers,
      })
    : new ApiError(429, 'Too many requests', { headers });
}

async function enforceSubjectRequest(
  db: Database,
  subjectKind: BudgetSubject,
  subjectValue: string,
  { operation, limit, windowSeconds, amount }: Omit<Budget, 'subject'> & { amount: number },
  now: Date,
): Promise<BudgetState> {
  if (![limit, windowSeconds, amount].every((value) => Number.isInteger(value) && value > 0)) {
    throw new Error('Usage limit, window and amount must be positive integers');
  }
  const { expires } = windowOf(windowSeconds, now);
  if (amount > limit) throw throttled(subjectKind, operation, expires, now);
  const count = await addToWindow(
    db,
    subjectKind,
    subjectValue,
    { operation, windowSeconds, amount, limit },
    now,
  );
  if (count === null) throw throttled(subjectKind, operation, expires, now);
  return { remaining: limit - count, resetSeconds: secondsUntil(expires, now) };
}

async function addToWindow(
  db: Database,
  subjectKind: BudgetSubject,
  subjectValue: string,
  {
    operation,
    windowSeconds,
    amount,
    limit,
  }: Pick<Budget, 'operation' | 'windowSeconds'> & { amount: number; limit?: number },
  now: Date,
): Promise<number | null> {
  const { started, expires } = windowOf(windowSeconds, now);
  const added = await db
    .insertInto('usage_windows')
    .values({
      id: randomUUID(),
      subject_kind: subjectKind,
      subject_hash: subjectHash(subjectValue),
      operation,
      window_started_at: started,
      expires_at: expires,
      count: amount,
      created_at: now,
      updated_at: now,
    })
    .onConflict((conflict) => {
      const update = conflict
        .constraint('uq_usage_window_subject_operation_start')
        .doUpdateSet({ count: sql`usage_windows.count + ${amount}`, updated_at: now });
      return limit === undefined
        ? update
        : update.where(sql<boolean>`usage_windows.count + ${amount} <= ${limit}`);
    })
    .returning('count')
    .executeTakeFirst();
  return added === undefined ? null : added.count;
}

export async function pruneSecurityEvents(
  db: Database,
  now: Date,
  { retentionDays, batch }: { retentionDays: number; batch: number },
  canAdmit: () => boolean = () => true,
): Promise<number> {
  if (!canAdmit()) return 0;
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  return await db.transaction().execute(async (trx) => {
    const rows = await trx
      .selectFrom('security_events')
      .select('id')
      .where('occurred_at', '<', cutoff)
      .orderBy('occurred_at')
      .limit(batch)
      .forUpdate()
      .skipLocked()
      .execute();
    if (!rows.length) return 0;
    const deleted = await trx
      .deleteFrom('security_events')
      .where(
        'id',
        'in',
        rows.map((row) => row.id),
      )
      .executeTakeFirst();
    return Number(deleted.numDeletedRows);
  });
}

export async function pruneUsageWindows(
  db: Database,
  now: Date,
  batch: number,
  canAdmit: () => boolean = () => true,
): Promise<number> {
  if (!canAdmit()) return 0;
  return await db.transaction().execute(async (trx) => {
    const rows = await trx
      .selectFrom('usage_windows')
      .select('id')
      .where('expires_at', '<=', now)
      .orderBy('expires_at')
      .limit(batch)
      .forUpdate()
      .skipLocked()
      .execute();
    if (!rows.length) return 0;
    const deleted = await trx
      .deleteFrom('usage_windows')
      .where(
        'id',
        'in',
        rows.map((row) => row.id),
      )
      .executeTakeFirst();
    return Number(deleted.numDeletedRows);
  });
}
