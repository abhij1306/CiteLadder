import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { auditRuntime } from '../src/audits/config.ts';
import { categoryByName } from '../src/commerce/catalog-store.ts';
import { enqueueCatalogProjection, projectCatalog } from '../src/commerce/projection.ts';
import { commerceFixture, importCatalog } from './commerce-support.ts';
import { prepareSavedShelf } from '../src/commerce/shelf-recovery.ts';
import { finalizeCommerceShelf } from '../src/commerce/shelf-metrics.ts';
import { auditTenant } from './audit-fixtures.ts';
import { recordAnswer } from './commerce-answer-fixtures.ts';
import { asOwner, testDatabase } from './support.ts';
import { VisibilityFixtures } from './visibility-fixtures.ts';

const db = testDatabase(),
  fixtures = new VisibilityFixtures(db),
  runtime = auditRuntime({});
const tasks: string[] = [];
afterEach(async () => {
  if (tasks.length) {
    await db.deleteFrom('execution_cost_projections').where('task_id', 'in', tasks).execute();
    await asOwner((owner) =>
      owner.deleteFrom('provider_attempts').where('task_id', 'in', tasks).execute(),
    );
  }
  await fixtures.cleanup();
  tasks.length = 0;
});
afterAll(async () => {
  await db.destroy();
});

type Tenant = Awaited<ReturnType<typeof auditTenant>>;
const scopeOf = (t: Tenant) => ({ workspaceId: t.workspaceId, projectId: t.projectId });
const csv = (rows: string[]) => ['link,title,brand', ...rows].join('\n');
const ROAD = 'https://shop.example/products/road,Acme Road Runner,Acme';
const TRAIL = 'https://shop.example/products/trail,Acme Trail Climber,Acme';
const ANSWER =
  '1. Acme Road Runner for daily road miles\n2. Acme Trail Climber for rocky trails\n3. A generic foam trainer';

async function brandAnswer(t: Tenant, answer: string, auditScope: 'brand' | 'commerce' = 'brand') {
  const recorded = await recordAnswer(db, t, answer, {
    runtime,
    worker: 'matching-worker',
    auditScope,
  });
  tasks.push(recorded.taskId);
  return recorded.auditId;
}

async function passes(workspaceId: string) {
  const rows = await db
    .selectFrom('commerce_match_passes as p')
    .leftJoin('commerce_catalog_revisions as r', 'r.id', 'p.catalog_revision_id')
    .leftJoin('commerce_recommendation_observations as o', 'o.pass_id', 'p.id')
    .select([
      'p.id',
      'p.mode',
      'p.target_kind',
      'r.revision_number',
      'o.observed_product',
      'o.observed_brand',
      'o.classification',
      'o.rank',
      'o.target_id',
    ])
    .where('p.workspace_id', '=', workspaceId)
    .orderBy('r.revision_number')
    .orderBy('o.rank')
    .execute();
  const grouped = new Map<
    string,
    { mode: string; target: string | null; revision: number | null; observed: string[] }
  >();
  for (const row of rows) {
    const pass = grouped.get(row.id) ?? {
      mode: row.mode,
      target: row.target_kind,
      revision: row.revision_number,
      observed: [],
    };
    if (row.classification)
      pass.observed.push(
        `${row.rank}:${row.classification}:${row.observed_product || row.observed_brand}`,
      );
    grouped.set(row.id, pass);
  }
  return [...grouped.values()];
}

describe('catalog matching in every answer', () => {
  it('matches a brand-run answer against the catalog revision its audit froze', async () => {
    const t = await auditTenant(db, fixtures);
    await importCatalog(db, scopeOf(t), csv([ROAD]));
    const auditId = await brandAnswer(t, ANSWER);

    const audit = await db
      .selectFrom('audits')
      .select('configuration')
      .where('id', '=', auditId)
      .executeTakeFirstOrThrow();
    expect(audit.configuration).toMatchObject({ commerce_catalog: { revision_number: 1 } });
    expect(await passes(t.workspaceId)).toEqual([
      {
        mode: 'live',
        target: null,
        revision: 1,
        observed: ['1:owned:Acme Road Runner', '2:brand_mention:Acme'],
      },
    ]);
  });

  it('credits each gendered row when the answer names the model alone', async () => {
    const t = await auditTenant(db, fixtures);
    await importCatalog(
      db,
      scopeOf(t),
      csv([
        "https://shop.example/products/road-m,Acme Road Runner Men's,Acme",
        "https://shop.example/products/road-w,Acme Road Runner Women's,Acme",
      ]),
    );
    await brandAnswer(t, '1. Acme Road Runner for daily road miles');
    const [pass] = await passes(t.workspaceId);
    expect(pass!.observed.toSorted()).toEqual([
      "1:owned:Acme Road Runner Men's",
      "1:owned:Acme Road Runner Women's",
    ]);
  });

  it('keeps crediting both gendered rows when a later card carries only the remembered key', async () => {
    const t = await auditTenant(db, fixtures);
    await importCatalog(
      db,
      scopeOf(t),
      csv([
        "https://shop.example/products/road-m,Acme Road Runner Men's,Acme",
        "https://shop.example/products/road-w,Acme Road Runner Women's,Acme",
      ]),
    );
    for (const title of ['Acme Road Runner', 'Renamed listing']) {
      const recorded = await recordAnswer(db, t, 'These are the top picks.', {
        runtime,
        worker: 'matching-worker',
        rawResponse: carousel([carouselCard({ title, product_id: 'road-key' })]),
      });
      tasks.push(recorded.taskId);
    }
    const credited = await db
      .selectFrom('commerce_recommendation_observations as o')
      .innerJoin('commerce_products as p', 'p.id', 'o.product_id')
      .select(['o.task_id', 'p.name'])
      .where('o.workspace_id', '=', t.workspaceId)
      .where('o.surface_kind', '=', 'shopping_result')
      .execute();
    expect(
      Object.values(Object.groupBy(credited, (row) => row.task_id)).map((rows) =>
        rows!.map((row) => row.name).toSorted(),
      ),
    ).toEqual([
      ["Acme Road Runner Men's", "Acme Road Runner Women's"],
      ["Acme Road Runner Men's", "Acme Road Runner Women's"],
    ]);
  });

  it('never re-matches an earlier answer after a catalog change; the next run matches the new revision', async () => {
    const t = await auditTenant(db, fixtures);
    await importCatalog(db, scopeOf(t), csv([ROAD]));
    await brandAnswer(t, ANSWER);
    const first = [
      {
        mode: 'live',
        target: null,
        revision: 1,
        observed: ['1:owned:Acme Road Runner', '2:brand_mention:Acme'],
      },
    ];
    expect(await passes(t.workspaceId)).toEqual(first);

    await importCatalog(db, scopeOf(t), csv([ROAD, TRAIL]));
    const revisions = await db
      .selectFrom('commerce_catalog_revisions')
      .select('revision_number')
      .where('workspace_id', '=', t.workspaceId)
      .orderBy('revision_number')
      .execute();
    expect(revisions.map((row) => row.revision_number)).toEqual([1, 2]);
    expect(await passes(t.workspaceId)).toEqual(first);

    await brandAnswer(t, ANSWER);
    expect(await passes(t.workspaceId)).toEqual([
      ...first,
      {
        mode: 'live',
        target: null,
        revision: 2,
        observed: ['1:owned:Acme Road Runner', '2:owned:Acme Trail Climber'],
      },
    ]);
  });

  it("counts a Commerce answer's latest pass in its AI Shelf snapshot", async () => {
    const t = await auditTenant(db, fixtures);
    const shoes = (rows: string[]) =>
      ['link,title,brand,category', ...rows.map((row) => `${row},Shoes`)].join('\n');
    await importCatalog(db, scopeOf(t), shoes([ROAD]));
    const category = await categoryByName(db, scopeOf(t), 'Shoes');
    await db
      .insertInto('commerce_prompt_targets')
      .values({
        id: randomUUID(),
        workspace_id: t.workspaceId,
        project_id: t.projectId,
        prompt_id: t.promptId,
        target_kind: 'category',
        target_id: category.id,
        template_version: 'test',
        approved_at: new Date(),
        created_at: new Date(),
      })
      .execute();
    const auditId = await brandAnswer(t, ANSWER, 'commerce');
    await importCatalog(db, scopeOf(t), shoes([ROAD, TRAIL]));
    expect(await passes(t.workspaceId)).toEqual([
      {
        mode: 'live',
        target: 'category',
        revision: 1,
        observed: ['1:owned:Acme Road Runner', '2:brand_mention:Acme', '3:unresolved:'],
      },
    ]);

    const audit = await db
      .selectFrom('audits')
      .selectAll()
      .where('workspace_id', '=', t.workspaceId)
      .where('id', '=', auditId)
      .executeTakeFirstOrThrow();
    await db.transaction().execute((trx) => finalizeCommerceShelf(trx, audit));
    const snapshot = await db
      .selectFrom('commerce_shelf_snapshots')
      .select(['successful_execution_count', 'source_observation_ids'])
      .where('workspace_id', '=', t.workspaceId)
      .where('audit_id', '=', auditId)
      .executeTakeFirstOrThrow();
    const latest = await db
      .selectFrom('commerce_recommendation_observations as o')
      .innerJoin('commerce_match_passes as p', 'p.id', 'o.pass_id')
      .select('o.id')
      .where('o.workspace_id', '=', t.workspaceId)
      .execute();
    expect(latest).toHaveLength(3);
    expect(snapshot.successful_execution_count).toBe(1);
    expect(new Set(snapshot.source_observation_ids as string[])).toEqual(
      new Set(latest.map((row) => row.id)),
    );

    let calls = 0;
    const resolver = {
      model: 'fixture',
      resolve: async () => {
        calls++;
        return { recommendations: [] };
      },
    };
    expect((await prepareSavedShelf(db, t.workspaceId, auditId, resolver)).size).toBe(0);
    expect(calls).toBe(0);
    await db
      .deleteFrom('commerce_match_passes')
      .where('workspace_id', '=', t.workspaceId)
      .execute();
    expect((await prepareSavedShelf(db, t.workspaceId, auditId, resolver)).size).toBe(1);
    expect(calls).toBe(1);
  });

  it('refuses a revision from another workspace', async () => {
    const t = await auditTenant(db, fixtures);
    const foreign = await auditTenant(db, fixtures);
    await brandAnswer(foreign, ANSWER);
    await importCatalog(db, scopeOf(t), csv([ROAD]));
    const [own] = await matchingTasks(t.workspaceId);
    const stolen = await enqueueTask(db, {
      workspaceId: foreign.workspaceId,
      projectId: foreign.projectId,
      kind: 'commerce_answer_matching',
      payload: own!.payload as Record<string, unknown>,
      keyParts: [],
      idempotencyKey: `test:${own!.id}:stolen`,
    });
    await runMatching(foreign.workspaceId, [stolen!]);
    expect(await passes(foreign.workspaceId)).toEqual([]);
    const foreignRevisions = await db
      .selectFrom('commerce_catalog_revisions')
      .select('id')
      .where('workspace_id', '=', foreign.workspaceId)
      .execute();
    expect(foreignRevisions).toEqual([]);
    await importCatalog(db, scopeOf(foreign), csv([ROAD]));
    const [foreignOwn] = await matchingTasks(foreign.workspaceId).then((rows) =>
      rows.filter((row) => row.id !== stolen),
    );
    await runMatching(foreign.workspaceId, [foreignOwn!.id]);
    expect(await passes(foreign.workspaceId)).toEqual([
      { mode: 'backfill', target: null, revision: 1, observed: ['1:owned:Acme Road Runner'] },
    ]);
  });

  it('gives a project without a catalog no matching work', async () => {
    const withoutCatalog = await auditTenant(db, fixtures);
    for (const t of [withoutCatalog]) {
      const auditId = await brandAnswer(t, ANSWER);
      const audit = await db
        .selectFrom('audits')
        .select('configuration')
        .where('id', '=', auditId)
        .executeTakeFirstOrThrow();
      expect(audit.configuration).not.toHaveProperty('commerce_catalog');
      expect(await passes(t.workspaceId)).toEqual([]);
    }
    const qualifying = await auditTenant(db, fixtures);
    await importCatalog(db, scopeOf(qualifying), csv([ROAD]));
    await brandAnswer(qualifying, ANSWER);
    expect((await passes(qualifying.workspaceId)).map((pass) => pass.observed)).toEqual([
      ['1:owned:Acme Road Runner', '2:brand_mention:Acme'],
    ]);
  });
});

describe('catalog revision per crawl', () => {
  it('records one projection revision for the crawl, and none again for an unchanged rerun', async () => {
    const s = await commerceFixture<{
      workspaceId: string;
      projectId: string;
      userId: string;
      crawlId: string;
    }>('seed');
    try {
      const context = { db, maxAttempts: 3, checkCancelled: async () => {} };
      await enqueueCatalogProjection(db, s, s.crawlId);
      const [task, ...extra] = await db
        .selectFrom('analytics_tasks')
        .selectAll()
        .where('workspace_id', '=', s.workspaceId)
        .where('task_kind', '=', 'commerce_catalog_projection')
        .execute();
      expect(extra).toEqual([]);
      const revisions = () =>
        db
          .selectFrom('commerce_catalog_revisions')
          .select(['revision_number', 'source_kind', 'source_id'])
          .where('workspace_id', '=', s.workspaceId)
          .execute();
      await projectCatalog(task!, context);
      await projectCatalog(task!, context);
      expect(await revisions()).toEqual([
        { revision_number: 1, source_kind: 'projection', source_id: s.crawlId },
      ]);
    } finally {
      await db.deleteFrom('workspaces').where('id', '=', s.workspaceId).execute();
      await db.deleteFrom('users').where('id', '=', s.userId).execute();
    }
  });
});
