import { randomUUID } from 'node:crypto';
import type { Database } from '../src/db/database.ts';
import { policy } from '../src/config.ts';
import type { CatalogFormat } from '../src/commerce/catalog-sources.ts';
import { applyImport, stageImport } from '../src/commerce/import.ts';
import type { CommerceScope } from '../src/commerce/reads.ts';
import { SiteFixtures, storedFacts, type SiteSeed } from './site-health-fixtures.ts';
import type { Tenant } from './visibility-fixtures.ts';
import { prompt, promptSet } from './prompt-fixtures.ts';
import { testDatabase } from './support.ts';

type CatalogPage = {
  url: string;
  kind: 'product' | 'category';
  facts: Record<string, unknown>;
  status?: number;
};
const defaultPages: CatalogPage[] = [false, true].map((product) => {
  const url = product
    ? 'https://example.com/products/widget'
    : 'https://example.com/collections/tools';
  return {
    url,
    kind: product ? 'product' : 'category',
    facts: {
      canonical_url: url,
      headings: { h1_texts: [product ? 'Widget' : 'Tools'] },
      structured_data: product
        ? { product: { sku: ['W1'], price: ['12.50'], price_currency: ['USD'] } }
        : {},
      links: { anchors: [{ region: 'main', url: '/collections/tools/products/widget' }] },
    },
  };
});

async function seed(db: Database, pages = defaultPages) {
  const fixtures = new SiteFixtures(db);
  const seed = await fixtures.crawl('queued');
  const brandId = randomUUID();
  const now = new Date();
  await db
    .insertInto('brands')
    .values({
      id: brandId,
      workspace_id: seed.workspaceId,
      project_id: seed.projectId,
      name: 'Acme',
      created_at: now,
      updated_at: now,
    })
    .execute();
  await db
    .insertInto('brand_profiles')
    .values({
      id: randomUUID(),
      workspace_id: seed.workspaceId,
      project_id: seed.projectId,
      brand_id: brandId,
      business_context: JSON.stringify({ business_model: 'retail' }),
      description: '',
      positioning: '',
      target_audience: '',
      products_services: '[]',
      sources: '[]',
      source_artifact_ids: '[]',
      created_at: now,
      updated_at: now,
    })
    .execute();
  const analyses: string[] = [];
  for (const { url, kind, facts, status } of pages) {
    const page = await /* NOSONAR */ fixtures.page(
      seed,
      url,
      storedFacts(facts),
      status ? { statusCode: status } : {},
    );
    await db // NOSONAR
      .updateTable('site_page_analyses')
      .set({ page_kind: kind })
      .where('workspace_id', '=', seed.workspaceId)
      .where('id', '=', page.analysisId)
      .execute();
    analyses.push(page.analysisId);
  }
  return {
    workspaceId: seed.workspaceId,
    projectId: seed.projectId,
    userId: seed.userId,
    crawlId: seed.crawlId,
    analyses,
  };
}

async function recrawl(db: Database, scope: Tenant, pages: CatalogPage[]) {
  const fixtures = new SiteFixtures(db);
  const profile = await db
    .selectFrom('site_health_profiles')
    .select(['id', 'root_url'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .executeTakeFirstOrThrow();
  const base = await db
    .selectFrom('site_crawls')
    .select('created_at')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .orderBy('created_at', 'desc')
    .executeTakeFirstOrThrow();
  const later = new Date(base.created_at.getTime() + 60_000);
  const tenant: SiteSeed = { ...scope, profileId: profile.id, root: profile.root_url, crawlId: '' };
  const seed: SiteSeed = {
    ...tenant,
    crawlId: await fixtures.sibling(tenant, { created_at: later }),
  };
  for (const { url, kind, facts, status } of pages) {
    const known = await db // NOSONAR
      .selectFrom('site_urls')
      .select('id')
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('normalized_url', '=', url)
      .executeTakeFirst();
    const page = await /* NOSONAR */ fixtures.page(seed, url, storedFacts(facts), {
      ...(known ? { siteUrlId: known.id } : {}),
      ...(status ? { statusCode: status } : {}),
    });
    await db // NOSONAR
      .updateTable('site_page_analyses')
      .set({ page_kind: kind })
      .where('workspace_id', '=', scope.workspaceId)
      .where('id', '=', page.analysisId)
      .execute();
  }
  return seed.crawlId;
}

async function commercePrompt(
  db: Database,
  workspace: string,
  project: string,
  target: string,
  kind = 'product',
) {
  const setId = await promptSet(db, project);
  const promptId = await prompt(db, setId, 'best tools for a small workshop');
  await db
    .updateTable('prompts')
    .set({ enabled: false, cohort: 'commerce' })
    .where('id', '=', promptId)
    .execute();
  await db
    .insertInto('commerce_prompt_targets')
    .values({
      id: randomUUID(),
      workspace_id: workspace,
      project_id: project,
      prompt_id: promptId,
      target_kind: kind,
      target_id: target,
      template_version: policy.commerce.buyer_prompts.version,
      created_at: new Date(),
    })
    .execute();
  const candidateId = randomUUID();
  await db
    .insertInto('commerce_competitor_candidates')
    .values({
      id: candidateId,
      workspace_id: workspace,
      project_id: project,
      target_kind: kind,
      target_id: target,
      canonical_url: 'https://rival.example/products/rival',
      product_name: 'Rival',
      brand_name: 'Rival',
      evidence: '{}',
      source_kind: 'tavily',
      state: 'pending',
      created_at: new Date(),
    })
    .execute();
  return { promptId, candidateId };
}

export async function importCatalog(
  db: Database,
  scope: CommerceScope,
  content: string,
  format: CatalogFormat = 'csv',
) {
  const staged = await stageImport(db, scope, { format, content, label: 'catalog.csv' });
  return applyImport(db, scope, staged.import_id, []);
}

export async function commerceFixture<T>(phase: string, ...args: string[]): Promise<T> {
  const db = testDatabase();
  try {
    return await db.transaction().execute(async (trx) => {
      if (phase === 'seed') return (await seed(trx)) as T;
      if (phase === 'pages') return (await seed(trx, JSON.parse(args[0]!))) as T;
      if (phase === 'recrawl')
        return (await recrawl(trx, JSON.parse(args[0]!), JSON.parse(args[1]!))) as T;
      if (phase === 'prompt')
        return (await commercePrompt(trx, args[0]!, args[1]!, args[2]!, args[3])) as T;
      throw new Error(`Unknown Commerce fixture phase: ${phase}`);
    });
  } finally {
    await db.destroy();
  }
}
