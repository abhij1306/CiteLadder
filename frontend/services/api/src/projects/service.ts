import { randomUUID } from 'node:crypto';

import {
  benchmarkModeSchema,
  projectSchema,
  projectSummarySchema,
} from '@citeladder/contracts/project';
import { sql, type Insertable, type Selectable } from 'kysely';
import type { z } from 'zod';

import { aliasSuggestions } from '../analysis/aliases.ts';
import { flagCommonWords } from '../analysis/common-words.ts';
import {
  entityKey,
  matchingBlock,
  projectEntityMatching,
  storedCommonWords,
  storedEntityMatching,
} from '../analysis/entity-matching.ts';
import { policy } from '../config.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { jsonObject } from '../db/json.ts';
import { ApiError, notFound } from '../errors.ts';
import type { Projects } from '../generated/db-schema.ts';
import { promptSetView } from '../prompts/views.ts';
import { acquireProjectLock } from '../prompts/locks.ts';
import { cleanList, domainsToSave, type ProjectCreate, type ProjectUpdate } from './inputs.ts';
import { brandLogoUrl, competitorLogoUrl } from './logos.ts';
import { saveCompetitorList } from './competitors.ts';
import {
  saveCompetitorList as saveCompetitorListCommand,
  type CompetitorWriter,
} from '../commands/competitors.ts';
import type { ProjectScope } from './brand-profile.ts';
import type { ProjectRowTable } from '../config/projects.ts';
import { chunksOf, firstOf } from '../lists.ts';
import { searchContext } from '../search-surfaces/locations.ts';

export type ProjectView = z.input<typeof projectSchema>;
const stringArray = projectSchema.shape.owned_domains;

async function projectRow(db: Database, scope: ProjectScope) {
  const row = await db
    .selectFrom('projects')
    .selectAll()
    .where('workspace_id', '=', scope.workspaceId)
    .where('id', '=', scope.projectId)
    .where('deletion_requested_at', 'is', null)
    .executeTakeFirst();
  if (!row) throw notFound('Project');
  return row;
}

function catalogBrandSample(db: Database, workspaceId: string, projectIds: string[]) {
  return db
    .selectFrom('projects')
    .innerJoinLateral(
      (eb) =>
        eb
          .selectFrom('commerce_products')
          .select('commerce_products.brand')
          .whereRef('commerce_products.project_id', '=', 'projects.id')
          .where('commerce_products.workspace_id', '=', workspaceId)
          .where('commerce_products.brand', '!=', '')
          .limit(policy.audits.analysis.alias_suggestion_products_max)
          .as('product'),
      (join) => join.onTrue(),
    )
    .select(['projects.id as project_id', 'product.brand'])
    .where('projects.workspace_id', '=', workspaceId)
    .where('projects.id', 'in', projectIds)
    .execute();
}

async function views(
  db: Database,
  workspaceId: string,
  rows: Selectable<Projects>[],
): Promise<ProjectView[]> {
  if (!rows.length) return [];
  const ids = rows.map((row) => row.id);
  const [brands, aliases, competitors, owned, unintended, profiles, sets, prompts, catalogBrands] =
    await Promise.all([
      db
        .selectFrom('brands')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('project_id', 'in', ids)
        .execute(),
      db
        .selectFrom('brand_aliases')
        .innerJoin('brands', 'brands.id', 'brand_aliases.brand_id')
        .selectAll('brand_aliases')
        .where('brand_aliases.workspace_id', '=', workspaceId)
        .where('brands.project_id', 'in', ids)
        .execute(),
      db
        .selectFrom('competitors')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('project_id', 'in', ids)
        .orderBy('created_at')
        .orderBy('id')
        .execute(),
      db
        .selectFrom('owned_domains')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('project_id', 'in', ids)
        .execute(),
      db
        .selectFrom('unintended_domains')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('project_id', 'in', ids)
        .execute(),
      db
        .selectFrom('brand_profiles')
        .select(['project_id', 'business_context', 'products_services'])
        .where('workspace_id', '=', workspaceId)
        .where('project_id', 'in', ids)
        .execute(),
      db
        .selectFrom('prompt_sets')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('project_id', 'in', ids)
        .orderBy('created_at')
        .orderBy('id')
        .execute(),
      db
        .selectFrom('prompts')
        .innerJoin('prompt_sets', 'prompt_sets.id', 'prompts.prompt_set_id')
        .innerJoin('projects', 'projects.id', 'prompt_sets.project_id')
        .selectAll('prompts')
        .where('projects.workspace_id', '=', workspaceId)
        .where('projects.id', 'in', ids)
        .orderBy('prompts.created_at')
        .orderBy('prompts.id')
        .execute(),
      catalogBrandSample(db, workspaceId, ids),
    ]);
  return rows.map((row) => {
    const brand = brands.find((item) => item.project_id === row.id);
    const brandName = brand?.name ?? row.brand_name;
    const brandAliases = aliases
      .filter((item) => item.brand_id === brand?.id)
      .map((item) => item.alias);
    const rivals = competitors
      .filter((item) => item.project_id === row.id)
      .map((item) => ({ ...item, aliases: stringArray.parse(item.aliases) }));
    const profile = profiles.find((item) => item.project_id === row.id);
    const ownedDomains = owned
      .filter((item) => item.project_id === row.id)
      .map((item) => item.domain);
    const matching = projectEntityMatching(profile?.business_context, [
      { name: brandName, aliases: brandAliases },
      ...rivals,
    ]);
    return {
      id: row.id,
      workspace_id: row.workspace_id,
      name: row.name,
      website_url: row.website_url,
      industry: row.industry,
      subindustry: row.subindustry,
      primary_market: row.primary_market,
      country_code: row.country_code,
      language_code: row.language_code,
      default_repetitions: row.default_repetitions,
      benchmark_mode: benchmarkModeSchema.parse(row.benchmark_mode),
      brand_name: brandName,
      brand: {
        aliases: brandAliases,
        alias_suggestions: aliasSuggestions({
          brandName,
          aliases: brandAliases,
          domains: [row.website_url, ...ownedDomains],
          written: catalogBrands.flatMap((item) =>
            item.project_id === row.id ? [item.brand] : [],
          ),
        }),
        logo_url: brand?.logo_asset_id ? brandLogoUrl(row.id) : null,
        matching: matching[entityKey(brandName)],
      },
      owned_domains: ownedDomains,
      unintended_domains: unintended
        .filter((item) => item.project_id === row.id)
        .map((item) => item.domain),
      competitors: rivals.map((item) => ({
        id: item.id,
        name: item.name,
        aliases: item.aliases,
        domains: stringArray.parse(item.domains),
        logo_url: item.logo_asset_id ? competitorLogoUrl(row.id, item.id) : null,
        matching: matching[entityKey(item.name)],
      })),
      prompt_sets: sets
        .filter((item) => item.project_id === row.id)
        .map((set) =>
          promptSetView(
            set,
            prompts.filter((item) => item.prompt_set_id === set.id),
          ),
        ),
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    };
  });
}

export async function readProject(db: Database, scope: ProjectScope): Promise<ProjectView> {
  const result = await views(db, scope.workspaceId, [await projectRow(db, scope)]);
  return firstOf(result, 'the view built for the loaded project');
}
type ProjectSummaryView = z.input<typeof projectSummarySchema>;

export async function listProjectSummaries(
  db: Database,
  workspaceId: string,
): Promise<ProjectSummaryView[]> {
  const rows = await db
    .selectFrom('projects')
    .leftJoinLateral(
      (eb) =>
        eb
          .selectFrom('brands')
          .select(['brands.name', 'brands.logo_asset_id'])
          .whereRef('brands.project_id', '=', 'projects.id')
          .where('brands.workspace_id', '=', workspaceId)
          .orderBy('brands.created_at')
          .orderBy('brands.id')
          .limit(1)
          .as('brand'),
      (join) => join.onTrue(),
    )
    .select([
      'projects.id',
      'projects.name',
      'projects.brand_name',
      'projects.website_url',
      'brand.name as brand_entity_name',
      'brand.logo_asset_id',
    ])
    .where('projects.workspace_id', '=', workspaceId)
    .where('projects.deletion_requested_at', 'is', null)
    .orderBy('projects.created_at', 'desc')
    .orderBy('projects.id', 'desc')
    .execute();
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    brand_name: row.brand_entity_name ?? row.brand_name,
    website_url: row.website_url,
    brand: { logo_url: row.logo_asset_id ? brandLogoUrl(row.id) : null },
  }));
}

export async function listProjects(db: Database, workspaceId: string): Promise<ProjectView[]> {
  const rows = await db
    .selectFrom('projects')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('deletion_requested_at', 'is', null)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  return views(db, workspaceId, rows);
}

export async function insertProject(
  db: Database,
  workspaceId: string,
  reviewerId: string | null,
  input: ProjectCreate,
  sources?: Record<string, unknown>,
  artifacts: Record<string, unknown> = {},
) {
  const now = new Date();
  const id = randomUUID();
  const {
    name,
    brand_name,
    website_url,
    industry,
    subindustry,
    primary_market,
    country_code,
    language_code,
    benchmark_mode,
    default_repetitions,
  } = input;
  await db
    .insertInto('projects')
    .values({
      id,
      workspace_id: workspaceId,
      name,
      brand_name,
      website_url,
      industry,
      subindustry,
      primary_market,
      country_code,
      language_code,
      benchmark_mode,
      default_repetitions,
      ...searchContext(country_code, language_code),
      created_at: now,
      updated_at: now,
    })
    .execute();
  const brandId = randomUUID();
  await db
    .insertInto('brands')
    .values({
      id: brandId,
      workspace_id: workspaceId,
      project_id: id,
      name: brand_name,
      logo_asset_id: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await saveCollections(db, { workspaceId, projectId: id }, brandId, input, now);
  await saveCompetitorList(db, { workspaceId, projectId: id }, input.competitors);
  const fields = {
    description: input.description,
    positioning: input.positioning,
    products_services: cleanList(input.products_services),
    target_audience: input.target_audience,
  };
  const provenance =
    sources ??
    Object.fromEntries(
      Object.entries(fields)
        .filter(([, value]) => value.length)
        .map(([key]) => [
          key,
          {
            origin: policy.brand_identity.profile_source_manual,
            review_state: reviewerId
              ? policy.brand_identity.profile_review_confirmed
              : 'unreviewed',
            reviewed_by: reviewerId,
            reviewed_at: reviewerId ? now.toISOString() : null,
          },
        ]),
    );
  await db
    .insertInto('brand_profiles')
    .values({
      id: randomUUID(),
      workspace_id: workspaceId,
      project_id: id,
      brand_id: brandId,
      ...fields,
      products_services: JSON.stringify(fields.products_services),
      business_context: JSON.stringify(input.business_context),
      sources: JSON.stringify(provenance),
      source_artifact_ids: JSON.stringify(artifacts),
      created_at: now,
      updated_at: now,
    })
    .execute();
  return id;
}

async function saveCollections(
  db: Database,
  { workspaceId, projectId }: ProjectScope,
  brandId: string,
  input: Pick<ProjectUpdate, 'brand' | 'owned_domains' | 'unintended_domains'>,
  now: Date,
) {
  if (input.brand !== undefined) {
    await db
      .deleteFrom('brand_aliases')
      .where('workspace_id', '=', workspaceId)
      .where('brand_id', '=', brandId)
      .execute();
    const values = cleanList(input.brand.aliases).map((alias) => ({
      id: randomUUID(),
      workspace_id: workspaceId,
      brand_id: brandId,
      alias,
      created_at: now,
    }));
    if (values.length) await db.insertInto('brand_aliases').values(values).execute();
  }
  for (const [table, values] of [
    ['owned_domains', input.owned_domains],
    ['unintended_domains', input.unintended_domains],
  ] as const) {
    if (values !== undefined)
      await saveDomainList(db, table, { workspaceId, projectId }, values, now); // NOSONAR
  }
}

const DOMAIN_INSERT_ROWS = 1000;
async function saveDomainList(
  db: Database,
  table: 'owned_domains' | 'unintended_domains',
  { workspaceId, projectId }: ProjectScope,
  values: readonly string[],
  now: Date,
) {
  const stored = await db
    .selectFrom(table)
    .select(['id', 'domain'])
    .where('workspace_id', '=', workspaceId)
    .where('project_id', '=', projectId)
    .execute();
  const domains = domainsToSave({
    label: table === 'owned_domains' ? 'Owned domains' : 'Unintended domains',
    submitted: values,
    stored: stored.length,
  });
  const submitted = new Map(domains.map((domain) => [domain.toLowerCase(), domain]));
  const kept = new Set<string>();
  const removed: string[] = [];
  const renamed: { id: string; domain: string }[] = [];
  for (const row of stored) {
    const key = row.domain.toLowerCase();
    const domain = kept.has(key) ? undefined : submitted.get(key);
    if (domain === undefined) {
      removed.push(row.id);
      continue;
    }
    kept.add(key);
    if (domain !== row.domain) renamed.push({ id: row.id, domain });
  }
  if (renamed.length)
    await sql`update ${sql.table(table)} as stored set domain = submitted.domain
      from unnest(${renamed.map((row) => row.id)}::uuid[], ${renamed.map((row) => row.domain)}::text[])
        as submitted(id, domain)
      where stored.id = submitted.id and stored.workspace_id = ${workspaceId}
        and stored.project_id = ${projectId}`.execute(db);
  if (removed.length)
    await db
      .deleteFrom(table)
      .where('workspace_id', '=', workspaceId)
      .where('project_id', '=', projectId)
      .where(sql<boolean>`id = any(${removed}::uuid[])`)
      .execute();
  const added = [...submitted]
    .filter(([key]) => !kept.has(key))
    .map(([, domain]) => ({
      id: randomUUID(),
      workspace_id: workspaceId,
      project_id: projectId,
      domain,
      created_at: now,
    }));
  for (const rows of chunksOf(added, DOMAIN_INSERT_ROWS))
    await db.insertInto(table).values(rows).execute(); // NOSONAR
}

export async function createProject(
  db: Database,
  workspaceId: string,
  userId: string,
  input: ProjectCreate,
) {
  const projectId = await db
    .transaction()
    .execute((trx) => insertProject(trx, workspaceId, userId, input));
  await flagCommonWords(db, { workspaceId, projectId });
  return readProject(db, { workspaceId, projectId });
}
async function replaceEntityMatching(
  db: Database,
  scope: ProjectScope,
  entries: NonNullable<ProjectUpdate['entity_matching']>,
) {
  const brand = await db
    .selectFrom('brands')
    .select('name')
    .where('project_id', '=', scope.projectId)
    .executeTakeFirst();
  const rivals = await db
    .selectFrom('competitors')
    .select('name')
    .where('project_id', '=', scope.projectId)
    .execute();
  const tracked = new Set([brand?.name ?? '', ...rivals.map((row) => row.name)].map(entityKey));
  const profile = await db
    .selectFrom('brand_profiles')
    .select(['id', 'business_context'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .forUpdate()
    .executeTakeFirst();
  if (!profile) throw new ApiError(409, 'Complete the brand profile before setting mention rules');
  const context = jsonObject(profile.business_context, 'brand_profiles.business_context');
  const saved = {
    ...storedEntityMatching(context),
    ...Object.fromEntries(
      entries.map(({ name, mode, context_terms, exclusion_phrases }) => [
        entityKey(name),
        {
          mode,
          context_terms: cleanList(context_terms),
          exclusion_phrases: cleanList(exclusion_phrases),
        },
      ]),
    ),
  };
  const entities = Object.fromEntries(Object.entries(saved).filter(([key]) => tracked.has(key)));
  await db
    .updateTable('brand_profiles')
    .set({
      business_context: JSON.stringify({
        ...context,
        entity_matching: matchingBlock(entities, storedCommonWords(context)),
      }),
      updated_at: new Date(),
    })
    .where('id', '=', profile.id)
    .execute();
}

export async function updateProject(
  db: Database,
  actor: CompetitorWriter,
  projectId: string,
  input: ProjectUpdate,
) {
  const scope = { workspaceId: actor.workspaceId, projectId };
  await inTransaction(db, async (trx) => {
    await acquireProjectLock(trx, scope.projectId);
    const row = await projectRow(trx, scope);
    const brand = await trx
      .selectFrom('brands')
      .selectAll()
      .where('project_id', '=', scope.projectId)
      .executeTakeFirstOrThrow();
    const {
      brand: brandInput,
      competitors,
      owned_domains,
      unintended_domains,
      entity_matching,
      ...fields
    } = input;
    const updates: Partial<Insertable<Projects>> = { ...fields, updated_at: new Date() };
    if (input.country_code !== undefined || input.language_code !== undefined)
      Object.assign(
        updates,
        searchContext(
          input.country_code ?? row.country_code,
          input.language_code ?? row.language_code,
        ),
      );
    await trx
      .updateTable('projects')
      .set(updates)
      .where('id', '=', row.id)
      .where('workspace_id', '=', scope.workspaceId)
      .execute();
    if (input.brand_name !== undefined)
      await trx
        .updateTable('brands')
        .set({ name: input.brand_name, updated_at: new Date() })
        .where('id', '=', brand.id)
        .execute();
    await saveCollections(
      trx,
      scope,
      brand.id,
      { brand: brandInput, owned_domains, unintended_domains },
      new Date(),
    );
    if (competitors !== undefined)
      await saveCompetitorListCommand(trx, actor, scope.projectId, competitors);
    if (entity_matching !== undefined) await replaceEntityMatching(trx, scope, entity_matching);
  });
  await flagCommonWords(db, scope);
  return readProject(db, scope);
}

export async function lockProjectRow(
  trx: Database,
  scope: ProjectScope,
  stage: 'live' | 'requested' = 'live',
) {
  const row = await trx
    .selectFrom('projects')
    .select('id')
    .where('workspace_id', '=', scope.workspaceId)
    .where('id', '=', scope.projectId)
    .where('deletion_requested_at', stage === 'live' ? 'is' : 'is not', null)
    .forUpdate()
    .executeTakeFirst();
  return row !== undefined;
}

export async function markProjectDeleted(trx: Database, scope: ProjectScope, at: Date) {
  await trx
    .updateTable('projects')
    .set({ deletion_requested_at: at, updated_at: at })
    .where('workspace_id', '=', scope.workspaceId)
    .where('id', '=', scope.projectId)
    .execute();
}

export async function deleteProjectRows(
  db: Database,
  scope: ProjectScope,
  rows: { table: ProjectRowTable; limit: number },
) {
  const table = sql.table(rows.table);
  const { workspaceId, projectId } = scope;
  const result = await sql`delete from ${table}
    where workspace_id = ${workspaceId} and project_id = ${projectId} and id in (
      select id from ${table} where workspace_id = ${workspaceId} and project_id = ${projectId}
      limit ${rows.limit})`.execute(db);
  return Number(result.numAffectedRows ?? 0);
}

/**
 * The deletion itself, for a caller holding the project lock and its
 * authority.
 */
export async function removeProject(trx: Database, scope: ProjectScope) {
  await trx
    .deleteFrom('projects')
    .where('workspace_id', '=', scope.workspaceId)
    .where('id', '=', scope.projectId)
    .execute();
}
