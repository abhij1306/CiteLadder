import { randomUUID } from 'node:crypto';

import type {
  RankKeywordsAdded,
  RankKeywordsAddRequest,
  RankKeywordsImportRequest,
} from '@citeladder/contracts/rank-tracking';
import { parse } from 'csv-parse/sync';

import { casefold } from '../casefold.ts';
import { policy } from '../config.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { fitsIndexKey } from '../db/index-key.ts';
import { ApiError, notFound } from '../errors.ts';
import type { ProjectScope as Scope } from '../projects/brand-profile.ts';
import { enqueueDerivedOpportunityRefresh } from '../opportunities/enqueue.ts';
import { resolveMarkets } from '../projects/markets.ts';
import { acquireProjectLock } from '../prompts/locks.ts';

const rt = policy.rank_tracking;

const keywordKey = (keyword: string) => casefold(keyword.split(/\s+/u).filter(Boolean).join(' '));

export function rankKeywords(db: Database, scope: Scope) {
  return db
    .selectFrom('rank_keywords')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId);
}

export function activeKeywords(db: Database, scope: Scope) {
  return rankKeywords(db, scope).where('stopped_at', 'is', null);
}

function csvKeywords(csv: string): string[] {
  let rows: unknown;
  try {
    rows = parse(csv, { relax_column_count: true, skip_empty_lines: true, trim: true, bom: true });
  } catch {
    throw new ApiError(422, 'The file is not a readable CSV', { code: 'rank_csv_invalid' });
  }
  const cells = Array.isArray(rows)
    ? rows.flatMap((row) => (Array.isArray(row) && typeof row[0] === 'string' ? [row[0]] : []))
    : [];
  const [first, ...rest] = cells;
  const body = first !== undefined && casefold(first) === casefold(rt.csv_header) ? rest : cells;
  return body.map((cell) => cell.trim()).filter(Boolean);
}

const tooLong = (keyword: string, key: string) =>
  Array.from(keyword).length > rt.keyword_max_chars ||
  Array.from(key).length > rt.keyword_max_chars ||
  !fitsIndexKey(key);

const refreshActions = (db: Database, scope: Scope, triggerId: string) =>
  enqueueDerivedOpportunityRefresh(db, {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    triggerKind: 'rank_keywords',
    triggerId,
  });

type KnownKeyword = { id: string; stopped_at: Date | null };
type KeywordPlan = {
  fresh: { keyword: string; key: string }[];
  resumed: string[];
  existing: number;
  rejected: RankKeywordsAdded['rejected'];
};

function planKeywords(
  keywords: readonly string[],
  known: ReadonlyMap<string, KnownKeyword>,
  capacity: number,
) {
  let room = capacity;
  const plan: KeywordPlan = { fresh: [], resumed: [], existing: 0, rejected: [] };
  const seen = new Set<string>();
  for (const raw of keywords) {
    const keyword = raw.trim().replaceAll(/\s+/gu, ' ');
    const key = keywordKey(keyword);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const row = known.get(key);
    if (row?.stopped_at === null) plan.existing++;
    else if (!row && tooLong(keyword, key)) plan.rejected.push({ keyword, reason: 'too_long' });
    else if (room <= 0) plan.rejected.push({ keyword, reason: 'limit' });
    else {
      room--;
      if (row) plan.resumed.push(row.id);
      else plan.fresh.push({ keyword, key });
    }
  }
  return plan;
}

export function addKeywords(
  db: Database,
  scope: Scope,
  input: RankKeywordsAddRequest & { userId: string | null; at?: Date },
): Promise<RankKeywordsAdded> {
  return inTransaction(db, async (trx) => {
    const at = input.at ?? new Date();
    await acquireProjectLock(trx, scope.projectId);
    const project = await trx
      .selectFrom('projects')
      .select('id')
      .where('workspace_id', '=', scope.workspaceId)
      .where('id', '=', scope.projectId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!project) throw notFound('Project');
    await resolveMarkets(trx, scope, [input.market_id]);
    const existingRows = await rankKeywords(trx, scope)
      .select(['id', 'keyword_key', 'market_id', 'device', 'stopped_at'])
      .execute();
    const plan = planKeywords(
      input.keywords,
      new Map(
        existingRows
          .filter((row) => row.market_id === input.market_id && row.device === input.device)
          .map((row) => [row.keyword_key, row]),
      ),
      rt.max_keywords - existingRows.filter((row) => row.stopped_at === null).length,
    );
    const rows = plan.fresh.map(({ keyword, key }) => ({
      id: randomUUID(),
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      keyword,
      keyword_key: key,
      market_id: input.market_id,
      device: input.device,
      created_by_user_id: input.userId,
      created_at: at,
    }));
    const inserted = rows.length
      ? await trx
          .insertInto('rank_keywords')
          .values(rows)
          .onConflict((conflict) => conflict.doNothing())
          .returning('id')
          .execute()
      : [];
    if (plan.resumed.length) {
      await trx
        .updateTable('rank_keywords')
        .set({ stopped_at: null })
        .where('workspace_id', '=', scope.workspaceId)
        .where('project_id', '=', scope.projectId)
        .where('id', 'in', plan.resumed)
        .execute();
      await refreshActions(trx, scope, `resume:${at.toISOString()}`);
    }
    return {
      added: inserted.length + plan.resumed.length,
      existing: plan.existing + rows.length - inserted.length,
      rejected: plan.rejected,
    };
  });
}

export async function importKeywords(
  db: Database,
  scope: Scope,
  input: RankKeywordsImportRequest & { userId: string | null },
) {
  const keywords = csvKeywords(input.csv);
  if (!keywords.length)
    throw new ApiError(422, 'The file has no keywords', { code: 'rank_csv_empty' });
  return addKeywords(db, scope, { ...input, keywords });
}

export function stopKeyword(db: Database, scope: Scope, keywordId: string) {
  return inTransaction(db, async (trx) => {
    const keyword = await rankKeywords(trx, scope)
      .select('stopped_at')
      .where('id', '=', keywordId)
      .forUpdate()
      .executeTakeFirst();
    if (!keyword) throw notFound('Keyword');
    if (keyword.stopped_at) return;
    await trx
      .updateTable('rank_keywords')
      .set({ stopped_at: new Date() })
      .where('workspace_id', '=', scope.workspaceId)
      .where('id', '=', keywordId)
      .execute();
    await refreshActions(trx, scope, `stop:${keywordId}`);
  });
}

export async function stopMarketKeywords(
  db: Database,
  scope: Scope,
  { marketId, at }: { marketId: string; at: Date },
) {
  const stopped = await db
    .updateTable('rank_keywords')
    .set({ stopped_at: at })
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('market_id', '=', marketId)
    .where('stopped_at', 'is', null)
    .executeTakeFirst();
  if (stopped.numUpdatedRows > 0n) await refreshActions(db, scope, `market:${marketId}`);
}
