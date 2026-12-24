import { budget, spendBudget } from '../abuse/usage.ts';
import { meterFor } from '../models/metering.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { record, strings } from '../db/json.ts';
import { getLogger } from '../logging.ts';
import { createJevClient, type JevClient } from '../models/jev.ts';
import { saveCommonWordFlags, type ProjectScope } from '../projects/brand-profile.ts';
import { singleWordNames, storedCommonWords } from './entity-matching.ts';

const C = policy.audits.analysis.common_word;
const logger = getLogger('app.analysis.common_words');

async function trackedNames(db: Database, { workspaceId, projectId }: ProjectScope) {
  const [project, brand, brandAliases, rivals] = await Promise.all([
    db
      .selectFrom('projects')
      .select('brand_name')
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', projectId)
      .executeTakeFirst(),
    db
      .selectFrom('brands')
      .select('name')
      .where('workspace_id', '=', workspaceId)
      .where('project_id', '=', projectId)
      .executeTakeFirst(),
    db
      .selectFrom('brand_aliases')
      .innerJoin('brands', 'brands.id', 'brand_aliases.brand_id')
      .select('brand_aliases.alias')
      .where('brand_aliases.workspace_id', '=', workspaceId)
      .where('brands.project_id', '=', projectId)
      .execute(),
    db
      .selectFrom('competitors')
      .select(['name', 'aliases'])
      .where('workspace_id', '=', workspaceId)
      .where('project_id', '=', projectId)
      .execute(),
  ]);
  const brandEntity = {
    name: brand?.name ?? project?.brand_name ?? '',
    aliases: brandAliases.map((row) => row.alias),
  };
  const entities = [
    brandEntity,
    ...rivals.map((row) => ({ name: row.name, aliases: strings(row.aliases) })),
  ];
  return new Map(entities.flatMap(singleWordNames));
}

async function commonWord(judge: JevClient, name: string, signal: AbortSignal) {
  try {
    const result = await judge.decide(
      { name },
      { common_word: { type: 'choice', instructions: C.question, criteria: C.choices } },
      signal,
    );
    const p = record(record(result.answers.common_word).probabilities).common_word;
    return typeof p === 'number' && p >= 0 && p <= 1 ? p >= C.threshold : null;
  } catch (error) {
    logger.warning('common word judgement failed', {
      error_class: error instanceof Error ? error.name : typeof error,
    });
    return null;
  }
}

async function judgeMissing(db: Database, scope: ProjectScope, client: JevClient) {
  const [tracked, profile] = await Promise.all([
    trackedNames(db, scope),
    db
      .selectFrom('brand_profiles')
      .select('business_context')
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .executeTakeFirst(),
  ]);
  if (!profile) return;
  const known = storedCommonWords(profile.business_context);
  const missing = [...tracked].filter(([key]) => known[key] === undefined).slice(0, C.judge_max);
  if (!missing.length) return;
  await spendBudget(db, budget('common_word_judge_calls', process.env), scope.workspaceId, {
    amount: missing.length,
  });
  const judge = meterFor(db, scope.workspaceId).jev(client, 'common_word_judge');
  const signal = AbortSignal.timeout(C.deadline_seconds * 1000);
  const judged = await Promise.all(
    missing.map(async ([key, name]) => [key, await commonWord(judge, name, signal)] as const),
  );
  const found = judged.filter((entry): entry is [string, boolean] => entry[1] !== null);
  if (!found.length) return;
  await saveCommonWordFlags(db, scope, {
    judged: Object.fromEntries(found),
    trackedNames: (trx) => trackedNames(trx, scope),
  });
}

export async function flagCommonWords(
  db: Database,
  scope: ProjectScope,
  client: JevClient | null = createJevClient(),
): Promise<void> {
  if (!client || db.isTransaction) return;
  try {
    await judgeMissing(db, scope, client);
  } catch (error) {
    logger.warning('common word flags not saved', {
      error_class: error instanceof Error ? error.name : typeof error,
    });
  }
}
