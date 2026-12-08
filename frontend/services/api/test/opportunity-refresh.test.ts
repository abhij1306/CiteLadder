import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.ts';
import { editProduct } from '../src/commerce/edits.ts';
import { actionItem, attachOrCreateAction } from '../src/opportunities/actions.ts';
import { updateActionStatus } from '../src/opportunities/action-decisions.ts';
import { policy } from '../src/config.ts';
import { loadWorkerSettings } from '../src/config/analytics.ts';
import { record } from '../src/db/json.ts';
import { recomputeOpportunities, refreshOpportunities } from '../src/opportunities/refresh.ts';
import { enqueueOpportunityRefresh } from '../src/opportunities/enqueue.ts';
import { drainWorkspace } from './analytics-drain.ts';
import { angleRun, seedOpportunityScenario, type OpportunitySeed } from './opportunity-fixtures.ts';
import { sourcePage } from './action-support.ts';
import { importCatalog } from './commerce-support.ts';
import { prompt, promptSet } from './prompt-fixtures.ts';
import { TEST_SESSION_COOKIE, sessionToken, testConfig, testDatabase } from './support.ts';
import { VisibilityFixtures, type Tenant } from './visibility-fixtures.ts';

const config = testConfig();
const db = testDatabase(config);
const visibility = new VisibilityFixtures(db);
const app = createApp(config, db);
const o = policy.opportunity.opportunities;
const URL_B = 'https://acme.test/b';

type Seed = OpportunitySeed;
const seeds: Seed[] = [];

async function seed(): Promise<Seed> {
  const created = await seedOpportunityScenario(db);
  const pageB = await db
    .selectFrom('site_urls')
    .select('id')
    .where('workspace_id', '=', created.workspace_id)
    .where('normalized_url', '=', URL_B)
    .executeTakeFirstOrThrow();
  await angleRun(db, scope(created), {
    angles: [
      {
        label: 'Soil testing',
        siteUrlId: pageB.id,
        members: [
          { url: 'https://globex.com/soil', title: 'Globex soil', competitor: true, citations: 5 },
          { url: 'https://review.example/soil', title: 'Soil kits compared', citations: 5 },
        ],
      },
    ],
  });
  await db.transaction().execute(async (trx) => {
    for (let replay = 0; replay < 2; replay++)
      await enqueueOpportunityRefresh(trx, {
        workspaceId: created.workspace_id,
        projectId: created.project_id,
        triggerKind: 'audit',
        triggerId: created.audit_id,
        maxAttempts: loadWorkerSettings({}).taskMaxAttempts,
      });
  });
  seeds.push(created);
  return created;
}

const scope = (s: Seed) => ({ workspaceId: s.workspace_id, projectId: s.project_id });

function live(s: Seed) {
  return db
    .selectFrom('opportunities')
    .selectAll()
    .where('workspace_id', '=', s.workspace_id)
    .where('superseded_at', 'is', null)
    .orderBy('priority_score', 'desc')
    .execute();
}

function byRule<T extends { rule_id: string }>(rows: T[], rule: string): T {
  const matches = rows.filter((row) => row.rule_id === rule);
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

async function snapshotCount(s: Seed) {
  const { count } = await db
    .selectFrom('opportunity_snapshots')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('workspace_id', '=', s.workspace_id)
    .executeTakeFirstOrThrow();
  return Number(count);
}

async function request(
  s: Seed,
  path: string,
  options: { method?: string; body?: unknown; as?: Seed } = {},
) {
  const actor = options.as ?? s;
  const headers: Record<string, string> = {
    cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: actor.user_id, ver: 0 })}`,
    'x-workspace-id': actor.workspace_id,
  };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await app.request(path, {
    method: options.method ?? 'GET',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return { status: response.status, response };
}

const drain = (s: Seed) => drainWorkspace(db, s.workspace_id, { owner: `pr7-${randomUUID()}` });

let own: Seed;
let foreign: Seed;

beforeAll(async () => {
  own = await seed();
  foreign = await seed();
  await drain(own);
  await drain(foreign);
});

afterAll(async () => {
  for (const s of seeds) {
    await db.deleteFrom('workspaces').where('id', '=', s.workspace_id).execute();
    await db.deleteFrom('users').where('id', '=', s.user_id).execute();
  }
  await visibility.cleanup();
  await db.destroy();
});

describe('opportunity_refresh', () => {
  it('preserves a frozen historical format identifier in the read response', async () => {
    const s = await seed();
    await drain(s);
    const row = (await live(s))[0]!;
    await db
      .updateTable('opportunities')
      .set({
        evidence: {
          ...record(row.evidence),
          content_handoff: { suggested_skill_id: 'retired_format' },
        },
      })
      .where('id', '=', row.id)
      .execute();
    const result = await request(s, `/api/v1/opportunities/${row.id}`);
    expect(result.status).toBe(200);
    expect(record(record(await result.response.json()).content_handoff).suggested_skill_id).toBe(
      'retired_format',
    );
  });
  it('claims the one native-enqueued task and persists exact provenance, one finding per Issues group', async () => {
    const tasks = await db
      .selectFrom('analytics_tasks')
      .select(['status', 'attempt_count', 'error_code'])
      .where('workspace_id', '=', own.workspace_id)
      .where('task_kind', '=', 'opportunity_refresh')
      .execute();
    expect(tasks).toEqual([{ status: 'succeeded', attempt_count: 1, error_code: '' }]);

    const snapshot = await db
      .selectFrom('opportunity_snapshots')
      .selectAll()
      .where('workspace_id', '=', own.workspace_id)
      .executeTakeFirstOrThrow();
    expect(snapshot).toMatchObject({
      audit_id: own.audit_id,
      site_crawl_id: own.crawl_id,
      total_count: 6,
      source_analysis_ids: [own.analysis0_id],
      analyzer_version: o.ANALYZER_VERSION,
      formula_version: o.FORMULA_VERSION,
    });
    expect(snapshot.source_issue_ids).toEqual(
      expect.arrayContaining([own.issue_structured_id, own.issue_content_id]),
    );
    expect(snapshot.source_issue_ids).toHaveLength(3);

    const rows = await live(own);
    expect(rows.map((row) => [row.rule_id, Number(row.priority_score)])).toEqual([
      ['brand_absent_high_value_prompt', 120],
      ['owned_page_not_cited', 80],
      ['content_gap_improve_page', 50],
      ['site_issue_family', 30],
      ['site_issue_family', 20],
      ['site_issue_family', 10],
    ]);
    const absent = byRule(rows, 'brand_absent_high_value_prompt');
    expect(absent).toMatchObject({
      target_key: `prompt:${own.prompt0_id}`,
      target_prompt_id: own.prompt0_id,
      source_analysis_ids: [own.analysis0_id],
      source_metric_ids: [own.metric_snapshot_id],
      source_issue_ids: [],
      source_traffic_ids: null,
    });
    const gap = byRule(rows, 'content_gap_improve_page');
    expect(gap).toMatchObject({ target_url: URL_B, source_issue_ids: [] });
    expect(rows.every((row) => row.action_id !== null)).toBe(true);
    const actions = await db
      .selectFrom('actions')
      .selectAll()
      .where('workspace_id', '=', own.workspace_id)
      .orderBy('target_kind')
      .orderBy('target_label')
      .execute();
    expect(
      actions.map(actionItem).map((item) => [item.target_kind, item.target_label, item.summary]),
    ).toEqual([
      [
        'issue_family',
        'Missing structured data',
        'Add schema.org structured data (JSON-LD preferred).',
      ],
      [
        'issue_family',
        'No answer-first content structure',
        'Open each section with a direct answer before elaborating.',
      ],
      ['issue_family', 'technical.title_missing', null],
      ['page', URL_B, 'Cited content angle your page does not win'],
      ['prompt', 'best crm for small teams', 'Brand absent on high-value prompt'],
    ]);
    expect(actions[3]!.member_opportunity_ids).toEqual([gap.id]);
  });

  it('replays a claimed refresh as a no-op when the snapshot is current', async () => {
    const before = await live(own);
    const snapshots = await snapshotCount(own);
    const template = await db
      .selectFrom('analytics_tasks')
      .selectAll()
      .where('workspace_id', '=', own.workspace_id)
      .executeTakeFirstOrThrow();

    await refreshOpportunities(template, { db, checkCancelled: async () => {}, maxAttempts: 3 });

    expect(await snapshotCount(own)).toBe(snapshots);
    expect((await live(own)).map((row) => row.id)).toEqual(before.map((row) => row.id));
  });

  it('refreshes once a source page is read, although audit, crawl and demand are unchanged', async () => {
    const s = await seed();
    await recomputeOpportunities(db, scope(s), { skipIfCurrent: true });
    const before = await snapshotCount(s);
    await recomputeOpportunities(db, scope(s), { skipIfCurrent: true });
    expect(await snapshotCount(s)).toBe(before);
    const page = await sourcePage(
      db,
      { workspace_id: s.workspace_id, project_id: s.project_id },
      'https://publisher.test/list',
      true,
    );
    await db
      .insertInto('source_page_snapshots')
      .values({
        workspace_id: s.workspace_id,
        project_id: s.project_id,
        id: randomUUID(),
        source_page_id: page.id,
        requested_url: 'https://publisher.test/list',
        final_url: 'https://publisher.test/list',
        outcome: 'inspected',
        body_bytes: 0,
        extracted_chars: 5000,
        fetched_at: new Date(),
        created_at: new Date(),
      })
      .execute();
    await recomputeOpportunities(db, scope(s), { skipIfCurrent: true });
    expect(await snapshotCount(s)).toBe(before + 1);
  });

  it('refreshes once a content-angle run succeeds, and not for a failed one', async () => {
    const s = await seed();
    await recomputeOpportunities(db, scope(s), { skipIfCurrent: true });
    const before = await snapshotCount(s);
    await angleRun(db, scope(s), { outcome: 'failed' });
    await recomputeOpportunities(db, scope(s), { skipIfCurrent: true });
    expect(await snapshotCount(s)).toBe(before);
    const { runId } = await angleRun(db, scope(s));
    const refreshed = await recomputeOpportunities(db, scope(s), { skipIfCurrent: true });
    expect(await snapshotCount(s)).toBe(before + 1);
    expect(record(refreshed.coverage.source_identity).content_angle_run_id).toBe(runId);
    await recomputeOpportunities(db, scope(s), { skipIfCurrent: true });
    expect(await snapshotCount(s)).toBe(before + 1);
  });

  it('refreshes once a catalog edit changes a product field, although no match pass is new', async () => {
    const s = await seed();
    const imported = await importCatalog(
      db,
      scope(s),
      'link,title,brand\nhttps://acme.test/products/one,One,Acme\n',
    );
    const productId = imported.row_outcomes[0]!.product_id!;
    await recomputeOpportunities(db, scope(s), { skipIfCurrent: true });
    const before = await snapshotCount(s);
    await recomputeOpportunities(db, scope(s), { skipIfCurrent: true });
    expect(await snapshotCount(s)).toBe(before);
    await editProduct(db, scope(s), productId, { description: 'Waterproof trail shoe' });
    await recomputeOpportunities(db, scope(s), { skipIfCurrent: true });
    expect(await snapshotCount(s)).toBe(before + 1);
    await recomputeOpportunities(db, scope(s), { skipIfCurrent: true });
    expect(await snapshotCount(s)).toBe(before + 1);
  });

  async function uncoveredCategoryRun(tenant: Tenant, completedAt: Date) {
    const auditId = await visibility.audit(tenant, {
      scope: 'commerce',
      completedAt,
      configuration: { commerce_measurement: { targets: [], prompt_target_ids: [] } },
    });
    const categoryId = randomUUID();
    const promptId = await prompt(db, await promptSet(db, tenant.projectId), `best ${categoryId}`);
    await db
      .insertInto('commerce_prompt_targets')
      .values({
        id: randomUUID(),
        workspace_id: tenant.workspaceId,
        project_id: tenant.projectId,
        prompt_id: promptId,
        target_kind: 'category',
        target_id: categoryId,
        template_version: 'test',
        approved_at: new Date(),
        created_at: new Date(),
      })
      .execute();
    await visibility.execution(tenant, {
      auditId,
      analysis: { citations: [{ url: 'https://reviews.example/best-shoes' }] },
    });
    await db
      .updateTable('audit_prompt_snapshots')
      .set({ prompt_id: promptId })
      .where('audit_id', '=', auditId)
      .execute();
    await db
      .insertInto('commerce_shelf_snapshots')
      .values({
        id: randomUUID(),
        workspace_id: tenant.workspaceId,
        project_id: tenant.projectId,
        audit_id: auditId,
        target_kind: 'category',
        target_id: categoryId,
        product_visibility: 0,
        share_of_shelf: null,
        average_shelf_position: null,
        first_position_win_rate: null,
        successful_execution_count: 2,
        recognized_slot_count: 0,
        ranked_execution_count: 0,
        formula_version: 'commerce-shelf-formulas-1',
        source_observation_ids: '[]',
        context_snapshot: '{}',
        created_at: new Date(),
      })
      .execute();
    return categoryId;
  }

  it('keeps brand and Commerce Actions when a Commerce run follows the brand run', async () => {
    const s = await seed();
    const tenant = { userId: s.user_id, workspaceId: s.workspace_id, projectId: s.project_id };
    const categoryId = await uncoveredCategoryRun(tenant, new Date(Date.now() + 60_000));
    await recomputeOpportunities(db, scope(s));
    const rows = await live(s);
    const rules = rows.map((row) => [row.rule_id, row.target_key]).toSorted();
    expect(rules).toEqual([
      ['brand_absent_high_value_prompt', `prompt:${s.prompt0_id}`],
      ['cited_alternatives_without_uploaded_presence', `category:${categoryId}`],
      ['content_gap_improve_page', `url:${URL_B}`],
      ['owned_page_not_cited', expect.any(String)],
      ['site_issue_family', 'issue-family:aeo.answer_first'],
      ['site_issue_family', 'issue-family:aeo.structured_data_present'],
      ['site_issue_family', 'issue-family:technical.title_missing'],
    ]);
    const snapshot = await db
      .selectFrom('opportunity_snapshots')
      .select('audit_id')
      .where('workspace_id', '=', s.workspace_id)
      .orderBy('created_at', 'desc')
      .executeTakeFirstOrThrow();
    expect(snapshot.audit_id).toBe(s.audit_id);
  });

  it('refreshes a project whose only source is Commerce when a newer Commerce run lands', async () => {
    const tenant = await visibility.tenant();
    const scoped = { workspaceId: tenant.workspaceId, projectId: tenant.projectId };
    await uncoveredCategoryRun(tenant, new Date(Date.now() - 60_000));
    await recomputeOpportunities(db, scoped);
    const second = await uncoveredCategoryRun(tenant, new Date());
    await recomputeOpportunities(db, scoped);

    const rows = await db
      .selectFrom('opportunities')
      .select(['rule_id', 'target_key'])
      .where('workspace_id', '=', tenant.workspaceId)
      .where('superseded_at', 'is', null)
      .execute();
    expect(rows.map((row) => [row.rule_id, row.target_key])).toEqual([
      ['cited_alternatives_without_uploaded_presence', `category:${second}`],
    ]);
  });

  it('lets exactly one of two concurrent workers claim a queued refresh', async () => {
    const snapshots = await snapshotCount(own);
    const template = await db
      .selectFrom('analytics_tasks')
      .selectAll()
      .where('workspace_id', '=', own.workspace_id)
      .executeTakeFirstOrThrow();
    const { id } = await db
      .insertInto('analytics_tasks')
      .values({
        ...template,
        id: randomUUID(),
        idempotency_key: `opportunity:manual:${randomUUID()}`,
        status: 'queued',
        attempt_count: 0,
        lease_owner: null,
        lease_expires_at: null,
        heartbeat_at: null,
        completed_at: null,
        error_code: '',
        error_detail: '',
        payload: JSON.stringify(template.payload),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await Promise.all([drain(own), drain(own)]);

    const task = await db
      .selectFrom('analytics_tasks')
      .select(['status', 'attempt_count'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(task).toEqual({ status: 'succeeded', attempt_count: 1 });
    expect(await snapshotCount(own)).toBe(snapshots);
  });

  it('serializes concurrent recomputes under the project lock without duplicating live rows', async () => {
    const before = await live(own);
    const snapshots = await snapshotCount(own);

    await Promise.all([
      recomputeOpportunities(db, scope(own)),
      recomputeOpportunities(db, scope(own)),
    ]);

    const after = await live(own);
    expect(await snapshotCount(own)).toBe(snapshots + 2);
    expect(after.map((row) => row.rule_id)).toEqual(before.map((row) => row.rule_id));
    expect(after.map((row) => row.action_id)).toEqual(before.map((row) => row.action_id));
    const superseded = await db
      .selectFrom('opportunities')
      .select(['id', 'superseded_by_id'])
      .where(
        'id',
        'in',
        before.map((row) => row.id),
      )
      .execute();
    expect(superseded.every((row) => row.superseded_by_id !== null)).toBe(true);
  });

  it('supersedes without mutating, keeps Action identity and closes vanished rows', async () => {
    const s = await seed();
    await recomputeOpportunities(db, scope(s));
    const first = await live(s);
    const analysis = await db
      .selectFrom('response_analyses')
      .selectAll()
      .where('workspace_id', '=', s.workspace_id)
      .where('id', '=', s.analysis0_id)
      .executeTakeFirstOrThrow();
    await db
      .insertInto('citations')
      .values({
        id: randomUUID(),
        workspace_id: s.workspace_id,
        audit_id: analysis.audit_id,
        analysis_id: analysis.id,
        artifact_id: analysis.artifact_id,
        analyzer_version: 'b6-analysis-1',
        ordinal: 2,
        url: 'https://acme.com/crm',
        title: 'Acme CRM',
        domain: 'acme.com',
        classification: 'owned',
        is_owned: true,
        is_unintended: false,
        created_at: new Date(),
      })
      .execute();

    const snapshot = await recomputeOpportunities(db, scope(s));

    expect(snapshot.total_count).toBe(4);
    const second = await live(s);
    expect(second.map((row) => row.rule_id)).toEqual([
      'content_gap_improve_page',
      'site_issue_family',
      'site_issue_family',
      'site_issue_family',
    ]);
    const closed = new Map(
      (
        await db
          .selectFrom('opportunities')
          .select(['id', 'superseded_by_id', 'superseded_at'])
          .where(
            'id',
            'in',
            first.map((row) => row.id),
          )
          .execute()
      ).map((row) => [row.id, row]),
    );
    const firstContent = byRule(first, 'content_gap_improve_page');
    const secondContent = byRule(second, 'content_gap_improve_page');
    expect(secondContent.id).not.toBe(firstContent.id);
    expect(secondContent.action_id).toBe(firstContent.action_id);
    expect(secondContent.evidence).toEqual(firstContent.evidence);
    expect(closed.get(firstContent.id)?.superseded_by_id).toBe(secondContent.id);
    const absent = closed.get(byRule(first, 'brand_absent_high_value_prompt').id);
    expect(absent?.superseded_at).not.toBeNull();
    expect(absent?.superseded_by_id).toBeNull();
    const cleared = await db
      .selectFrom('actions')
      .select(['member_opportunity_ids', 'priority_score', 'evidence_cleared_at', 'diagnosis'])
      .where('id', '=', byRule(first, 'brand_absent_high_value_prompt').action_id!)
      .executeTakeFirstOrThrow();
    expect(cleared.member_opportunity_ids).toEqual([]);
    expect(cleared.diagnosis).toEqual({});
    expect(cleared.priority_score).toBeNull();
    expect(cleared.evidence_cleared_at).not.toBeNull();
  });

  it('keeps a dismissed status across a refresh', async () => {
    const s = await seed();
    await recomputeOpportunities(db, scope(s));
    const thin = byRule(await live(s), 'content_gap_improve_page');
    await updateActionStatus(
      db,
      { workspaceId: s.workspace_id, projectId: null },
      thin.action_id!,
      'dismissed',
      s.user_id,
    );

    await recomputeOpportunities(db, scope(s));

    const action = await db
      .selectFrom('actions')
      .select(['status', 'member_opportunity_ids'])
      .where('id', '=', thin.action_id!)
      .executeTakeFirstOrThrow();
    expect(action.status).toBe('dismissed');
    expect(action.member_opportunity_ids).toEqual([
      byRule(await live(s), 'content_gap_improve_page').id,
    ]);
  });

  it('adopts an Agent-created page Action instead of opening a second one', async () => {
    const s = await seed();
    const agent = await db
      .transaction()
      .execute((trx) =>
        attachOrCreateAction(trx, scope(s), 'page', 'https://ACME.test/b', s.user_id),
      );

    await recomputeOpportunities(db, scope(s));

    const thin = byRule(await live(s), 'content_gap_improve_page');
    expect(thin.action_id).toBe(agent.id);
    const action = await db
      .selectFrom('actions')
      .select(['origin', 'target_url'])
      .where('id', '=', agent.id)
      .executeTakeFirstOrThrow();
    expect(action).toEqual({ origin: 'agent', target_url: URL_B });
  });
});

describe('Opportunity routes', () => {
  const base = (s: Seed) => `/api/v1/projects/${s.project_id}/opportunities`;

  it('lists and orders the persisted rows with a version', async () => {
    const rows = await live(own);
    const listed = await request(own, base(own));
    expect(listed.status).toBe(200);
    const page = (await listed.response.json()) as {
      items: { id: string; order_source: string }[];
    };
    expect(page.items.map((item) => item.id)).toEqual(rows.map((row) => row.id));

    const reversed = rows.map((row) => row.id).reverse();
    const body = { ordered_opportunity_ids: reversed, expected_version: 0 };
    const ordered = await request(own, `${base(own)}/order`, { method: 'PUT', body });
    expect(ordered.status).toBe(200);
    const relisted = (await (await request(own, base(own))).response.json()) as typeof page;
    expect(relisted.items.map((item) => [item.id, item.order_source])).toEqual(
      reversed.map((id) => [id, 'manual']),
    );
    const stale = await request(own, `${base(own)}/order`, { method: 'PUT', body });
    expect(stale.status).toBe(409);
    expect(((await stale.response.json()) as { error: { code: string } }).error.code).toBe(
      'opportunity_order_conflict',
    );
  });

  it('pages by keyset, filters, and rejects a foreign cursor or unknown token', async () => {
    const s = await seed();
    await recomputeOpportunities(db, scope(s));
    type Page = { items: { rule_id: string }[]; next_cursor: string | null };
    const read = async (query: string) => {
      const { status, response } = await request(s, `${base(s)}?${query}`);
      return { status, body: (await response.json()) as Page & { error: { code: string } } };
    };

    const first = await read('limit=3');
    const rest = await read(`limit=3&cursor=${first.body.next_cursor}`);
    expect([...first.body.items, ...rest.body.items].map((item) => item.rule_id)).toEqual([
      'brand_absent_high_value_prompt',
      'owned_page_not_cited',
      'content_gap_improve_page',
      'site_issue_family',
      'site_issue_family',
      'site_issue_family',
    ]);
    expect(rest.body.next_cursor).toBeNull();
    expect(
      (await read('rule_id=content_gap_improve_page')).body.items.map((item) => item.rule_id),
    ).toEqual(['content_gap_improve_page']);
    expect((await read('min_priority=80')).body.items).toHaveLength(2);

    const replayed = await read(
      `limit=2&rule_id=content_gap_improve_page&cursor=${first.body.next_cursor}`,
    );
    expect([replayed.status, replayed.body.error.code]).toEqual([400, 'invalid_cursor']);
    const malformed = await read('cursor=not*a*cursor');
    expect([malformed.status, malformed.body.error.code]).toEqual([400, 'invalid_cursor']);
    for (const query of ['type=bogus', 'severity=bogus', 'status=bogus', 'min_priority=0x10'])
      expect([query, (await read(query)).status]).toEqual([query, 422]);

    const thin = byRule(await live(s), 'content_gap_improve_page');
    await updateActionStatus(
      db,
      { workspaceId: s.workspace_id, projectId: null },
      thin.action_id!,
      'dismissed',
      s.user_id,
    );
    expect((await read('status=dismissed')).body.items.map((item) => item.rule_id)).toEqual([
      'content_gap_improve_page',
    ]);
  });

  it('serves an Opportunity detail with its exact source analyses to the owner', async () => {
    const s = await seed();
    await recomputeOpportunities(db, scope(s));
    const row = byRule(await live(s), 'brand_absent_high_value_prompt');
    const { status, response } = await request(s, `/api/v1/opportunities/${row.id}`);
    expect(status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: row.id,
      source_analysis_ids: [s.analysis0_id],
    });
  });

  it('is not found to a non-member', async () => {
    const response = await app.request(base(own));
    expect(response.status).toBe(404);
  });

  it('hides every route from a non-member', async () => {
    const [row] = await live(own);
    const paths: [string, string, unknown?][] = [
      ['GET', base(own)],
      ['GET', `/api/v1/opportunities/${row!.id}`],
      ['PUT', `${base(own)}/order`, { ordered_opportunity_ids: [], expected_version: 0 }],
    ];
    const snapshots = await snapshotCount(own);
    for (const [method, path, body] of paths) {
      const response = await request(own, path, { method, body, as: foreign });
      expect([method, path, response.status]).toEqual([method, path, 404]);
    }
    expect(await snapshotCount(own)).toBe(snapshots);
  });
});
