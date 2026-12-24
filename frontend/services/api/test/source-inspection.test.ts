import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { policy } from '../src/config.ts';
import { record } from '../src/db/json.ts';
import { enqueueTask } from '../src/queue/enqueue.ts';
import { createWebsiteFetcher } from '../src/safe-fetch.ts';
import { authorizeAcquisition } from '../src/web-evidence/acquisition.ts';
import { nimbleSettings } from '../src/web-evidence/nimble-client.ts';
import { pageIdentity } from '../src/source-pages/identity.ts';
import { claimPages, spendRedirect } from '../src/source-pages/admission.ts';
import { assessPage } from '../src/source-pages/assessment.ts';
import { extractSourcePage } from '../src/source-pages/extract.ts';
import { recordInspection, type FetchOutcome } from '../src/source-pages/persistence.ts';
import { latestReadings, projectRoster } from '../src/source-pages/reading.ts';
import { gapPageHashes } from '../src/visibility/page-standing.ts';
import { resolveCitation, syncCitedPages, syncPages } from '../src/source-pages/sync.ts';
import { sourcePageInspector, compensateInspection } from '../src/source-pages/inspector.ts';
import { refreshDifferentiation } from '../src/source-pages/differentiation.ts';
import { testDatabase } from './support.ts';
import { VisibilityFixtures } from './visibility-fixtures.ts';

const db = testDatabase();
const fixtures = new VisibilityFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});
async function seed(urls = ['https://publisher.test/review']) {
  const tenant = await fixtures.tenant();
  const configuration = {
    brand_name: 'Acme',
    brand_aliases: [],
    competitors: [{ name: 'Rival', aliases: [] }],
  };
  const audit = await fixtures.audit(tenant, { configuration });
  await fixtures.execution(tenant, {
    auditId: audit,
    analysis: { citations: urls.map((url) => ({ url, urlHash: pageIdentity(url)?.hash ?? null })) },
  });
  for (const url of urls)
    await db
      .updateTable('citations')
      .set({
        canonical_url: pageIdentity(url)?.url ?? null,
        url_identity_method: 'verbatim',
        url_identity_version: policy.source_pages.identity_version,
      })
      .where('workspace_id', '=', tenant.workspaceId)
      .where('audit_id', '=', audit)
      .where('url', '=', url)
      .execute();
  const scope = { workspaceId: tenant.workspaceId, projectId: tenant.projectId };
  const id = await enqueueTask(db, {
    ...scope,
    kind: 'source_page_inspection',
    keyParts: [audit],
    payload: { audit_id: audit },
    maxAttempts: 2,
  });
  const task = await db
    .updateTable('analytics_tasks')
    .set({
      status: 'running',
      lease_owner: 'source-test',
      lease_expires_at: new Date(Date.now() + 120000),
    })
    .where('id', '=', id!)
    .returningAll()
    .executeTakeFirstOrThrow();
  return { ...tenant, scope, audit, task, configuration };
}
const inspectedFetch = (url: string): FetchOutcome => ({
  outcome: 'inspected',
  requestedUrl: url,
  via: { provider: 'nimble', driver: 'vx6' },
  response: {
    finalUrl: url,
    status: 200,
    type: 'text/html',
    charset: null,
    bytes: 0,
    redirects: [],
    headers: null,
  },
});
it('synchronizes canonical citation recurrence idempotently and serializes concurrent budget admission', async () => {
  const own = await seed(
    Array.from({ length: 10 }, (_value, index) => `https://publisher.test/page-${index}`),
  );
  await syncPages(db, own.scope, own.audit, projectRoster(own.configuration));
  await syncPages(db, own.scope, own.audit, projectRoster(own.configuration));
  expect(
    (
      await db
        .selectFrom('source_pages')
        .select('recurrence_count')
        .where('project_id', '=', own.projectId)
        .execute()
    ).map((row) => row.recurrence_count),
  ).toEqual(Array(10).fill(1));
  await db
    .insertInto('source_page_inspection_spend')
    .values({
      id: randomUUID(),
      workspace_id: own.workspaceId,
      project_id: own.projectId,
      source_page_id: null,
      spend_kind: 'page',
      units: policy.source_pages.budget_per_window - 1,
      idempotency_key: randomUUID(),
      created_at: new Date(),
    })
    .execute();
  const claims = await Promise.all([claimPages(db, own.scope), claimPages(db, own.scope)]);
  expect(claims.flat()).toHaveLength(1);
  expect(await spendRedirect(db, own.scope, 'https://redirect.test/token')).toBe('exhausted');
  const foreign = await fixtures.tenant();
  await expect(
    claimPages(db, { workspaceId: foreign.workspaceId, projectId: own.projectId }),
  ).rejects.toThrow('outside its workspace');
});
it('appends exact snapshot and quoted-presence provenance only under the owning task and page leases', async () => {
  const own = await seed();
  await syncPages(db, own.scope, own.audit, projectRoster(own.configuration));
  const claim = (await claimPages(db, own.scope))[0]!;
  const page = extractSourcePage(
    Buffer.from(`<h1>Acme review</h1><p>${'Acme describes its tools. '.repeat(40)}</p>`),
  );
  const assessment = assessPage(page, own.configuration);
  const fetch = inspectedFetch(claim.url);
  expect(
    await recordInspection(
      db,
      { ...own.task, lease_owner: 'stale' },
      {
        scope: own.scope,
        pageId: claim.id,
        lease: claim.lease,
        fetch,
        auditId: own.audit,
        roster: projectRoster(own.configuration),
        extracted: page,
        assessment,
      },
    ),
  ).toBeNull();
  expect(
    await recordInspection(db, own.task, {
      scope: own.scope,
      pageId: claim.id,
      lease: new Date(0),
      fetch,
      auditId: own.audit,
      roster: projectRoster(own.configuration),
      extracted: page,
      assessment,
    }),
  ).toBeNull();
  const foreign = await seed();
  expect(
    await recordInspection(db, own.task, {
      scope: own.scope,
      pageId: claim.id,
      lease: claim.lease,
      fetch,
      auditId: foreign.audit,
      roster: projectRoster(own.configuration),
      extracted: page,
      assessment,
    }),
  ).toBeNull();
  const snapshot = await recordInspection(db, own.task, {
    scope: own.scope,
    pageId: claim.id,
    lease: claim.lease,
    fetch,
    auditId: own.audit,
    roster: projectRoster(own.configuration),
    extracted: page,
    assessment,
  });
  expect(snapshot).not.toBeNull();
  expect(
    await recordInspection(db, own.task, {
      scope: own.scope,
      pageId: claim.id,
      lease: claim.lease,
      fetch,
      auditId: own.audit,
      roster: projectRoster(own.configuration),
      extracted: page,
      assessment,
    }),
  ).toBeNull();
  const persisted = await db
    .selectFrom('source_page_snapshots')
    .selectAll()
    .where('source_page_id', '=', claim.id)
    .execute();
  expect(persisted).toHaveLength(1);
  const presence = await db
    .selectFrom('source_page_entity_presences')
    .selectAll()
    .where('snapshot_id', '=', snapshot!)
    .where('entity_kind', '=', 'brand')
    .executeTakeFirstOrThrow();
  expect(presence.presence).toBe('present');
  expect(record(persisted[0]!.page_facts).headings).toEqual(['Acme review']);
  expect(presence.roster_version).toBe(projectRoster(own.configuration));
  expect(
    (
      await db
        .selectFrom('source_pages')
        .select('latest_snapshot_id')
        .where('id', '=', claim.id)
        .executeTakeFirstOrThrow()
    ).latest_snapshot_id,
  ).toBe(snapshot);
});
it('stops counting a reading judged against an outdated roster until the page is read again', async () => {
  const own = await seed(['https://publisher.test/listed', 'https://publisher.test/other']);
  await syncPages(db, own.scope, own.audit, projectRoster(own.configuration));
  const [first, second] = await claimPages(db, own.scope);
  const filler = 'Other words. '.repeat(100);
  const read = async (claim: NonNullable<typeof first>, configuration: Record<string, unknown>) => {
    const page = extractSourcePage(Buffer.from(`<p>Rival is listed here. ${filler}</p>`));
    await recordInspection(db, own.task, {
      scope: own.scope,
      pageId: claim.id,
      lease: claim.lease,
      fetch: inspectedFetch(claim.url),
      auditId: own.audit,
      roster: projectRoster(configuration),
      extracted: page,
      assessment: assessPage(page, configuration),
    });
  };
  const selection = {
    ...own.scope,
    marketId: null,
    auditId: null,
    auditIds: null,
    logicalEngine: null,
    cohort: 'all',
    fromAt: null,
    toAt: null,
  };
  const gaps = async () =>
    (
      await sql<{
        url_hash: string;
      }>`select url_hash from (${gapPageHashes(selection)}) gap`.execute(db)
    ).rows.map((row) => row.url_hash);
  const hashOf = async (id: string) =>
    (
      await db
        .selectFrom('source_pages')
        .select('url_hash')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).url_hash;

  await read(first!, own.configuration);
  expect([...(await latestReadings(db, own.scope, [first!.id])).keys()]).toEqual([first!.id]);
  expect(await gaps()).toEqual([await hashOf(first!.id)]);

  await new Promise<void>((resolve) => {
    setTimeout(resolve, 5);
  });
  const withoutRival = { ...own.configuration, competitors: [] };
  await read(second!, withoutRival);
  expect([...(await latestReadings(db, own.scope, [first!.id, second!.id])).keys()]).toEqual([
    second!.id,
  ]);
  expect(await gaps()).toEqual([]);
});
it('inspects claimed pages through one provider batch, keeps a provider block distinct and does not resend fresh evidence', async () => {
  const own = await seed([
    'https://publisher.test/review',
    'https://publisher.test/walled',
    'https://publisher.test/nested',
  ]);
  const nested = '<div>'.repeat(policy.web_fetch.markup_max_depth + 1);
  const html = `<h1>Acme review</h1><p>${'Acme tools are measured here. '.repeat(30)}</p>`;
  const submitted: unknown[] = [];
  const transport = vi.fn(async (url: unknown, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === '/v2/extract/batch') {
      expect(
        await db
          .selectFrom('source_page_inspection_spend')
          .select('id')
          .where('project_id', '=', own.projectId)
          .execute(),
      ).toHaveLength(3);
      const body = z
        .object({ inputs: z.array(z.object({ url: z.string() })) })
        .parse(JSON.parse(String(init?.body)));
      submitted.push(...body.inputs.map((input) => input.url));
      return Response.json({
        batch_id: 'batch-1',
        batch_size: body.inputs.length,
        tasks: body.inputs.map((input) => ({
          id: new URL(input.url).pathname,
          state: 'pending',
          input,
        })),
      });
    }
    if (path === '/v2/batches/batch-1/progress')
      return Response.json({
        status: 'success',
        id: 'batch-1',
        completed: true,
        completed_count: 3,
        progress: 1,
      });
    if (path === '/v2/batches/batch-1')
      return Response.json({
        tasks: [
          { id: '/review', state: 'success', status_code: 200 },
          { id: '/nested', state: 'success', status_code: 200 },
          { id: '/walled', state: 'error', status_code: 403, error_type: 'blocked' },
        ],
      });
    const read = /^\/v2\/tasks\/%2F(review|nested)\/results$/u.exec(path)?.[1];
    if (read)
      return Response.json({
        url: `https://publisher.test/${read}`,
        status: 'success',
        status_code: 200,
        data: { html: read === 'review' ? html : nested, headers: { 'content-type': 'text/html' } },
        metadata: { driver: 'vx8' },
      });
    throw new Error(`unexpected ${path}`);
  });
  const execute = sourcePageInspector({
    transport,
    settings: { ...nimbleSettings({}), nimble_api_key: 'test-only', web_extract_poll_seconds: 0 },
  });
  const context = { db, maxAttempts: 2, checkCancelled: async () => {} };
  await execute(own.task, context);
  await execute(own.task, context);
  expect(submitted.toSorted()).toEqual([
    'https://publisher.test/nested',
    'https://publisher.test/review',
    'https://publisher.test/walled',
  ]);
  const pages = await db
    .selectFrom('source_pages')
    .select(['canonical_url', 'inspection_state'])
    .where('project_id', '=', own.projectId)
    .orderBy('canonical_url')
    .execute();
  expect(pages.map((row) => row.inspection_state)).toEqual(['failed', 'inspected', 'blocked']);
  expect(
    await db
      .selectFrom('source_page_snapshots')
      .select([
        'outcome',
        'outcome_reason',
        'robots_state',
        'status_code',
        'fetch_provider',
        'fetch_driver',
      ])
      .where('project_id', '=', own.projectId)
      .orderBy('outcome')
      .execute(),
  ).toEqual([
    {
      outcome: 'blocked',
      outcome_reason: 'provider_blocked',
      robots_state: null,
      status_code: 403,
      fetch_provider: 'nimble',
      fetch_driver: null,
    },
    {
      outcome: 'failed',
      outcome_reason: 'page_too_complex',
      robots_state: null,
      status_code: 200,
      fetch_provider: 'nimble',
      fetch_driver: 'vx8',
    },
    {
      outcome: 'inspected',
      outcome_reason: null,
      robots_state: null,
      status_code: 200,
      fetch_provider: 'nimble',
      fetch_driver: 'vx8',
    },
  ]);
  expect(
    await db
      .selectFrom('analytics_tasks')
      .select('id')
      .where('project_id', '=', own.projectId)
      .where('task_kind', 'in', ['opportunity_refresh', 'opportunity_verification'])
      .execute(),
  ).toHaveLength(1);
});
it('keeps terminal handoff idempotent and rejects a task whose project belongs to another workspace', async () => {
  const own = await seed();
  const foreign = await fixtures.tenant();
  await db
    .updateTable('analytics_tasks')
    .set({ status: 'failed' })
    .where('id', '=', own.task.id)
    .execute();
  await compensateInspection(db, own.task);
  await compensateInspection(db, own.task);
  expect(
    await db
      .selectFrom('analytics_tasks')
      .select('id')
      .where('project_id', '=', own.projectId)
      .where('task_kind', '=', 'opportunity_refresh')
      .execute(),
  ).toHaveLength(1);
  await expect(
    compensateInspection(db, { ...own.task, workspace_id: foreign.workspaceId }),
  ).rejects.toThrow('outside its workspace');
});
it('rechecks parent and IDNA suppression, resumption and global stops without treating a TLD as a stop', async () => {
  const own = await seed();
  const domains = ['suppressed-pr18.test', 'xn--bcher-kva.test', 'test', '*'];
  await db
    .insertInto('web_acquisition_controls')
    .values({
      domain: 'suppressed-pr18.test',
      blocked: true,
      reason: 'test-only',
      actor_id: own.userId,
      updated_at: new Date(),
    })
    .execute();
  try {
    await expect(
      authorizeAcquisition(db, new URL('https://sub.suppressed-pr18.test/page')),
    ).rejects.toMatchObject({ code: 'acquisition_unavailable' });
    await expect(
      authorizeAcquisition(db, new URL('https://notsuppressed-pr18.test/page')),
    ).resolves.toBeUndefined();
    await db
      .updateTable('web_acquisition_controls')
      .set({ blocked: false })
      .where('domain', '=', domains[0]!)
      .execute();
    await expect(
      authorizeAcquisition(db, new URL('https://sub.suppressed-pr18.test/page')),
    ).resolves.toBeUndefined();
    await db
      .insertInto('web_acquisition_controls')
      .values(
        domains.slice(1, 3).map((domain) => ({
          domain,
          blocked: true,
          reason: 'test-only',
          actor_id: own.userId,
          updated_at: new Date(),
        })),
      )
      .execute();
    await expect(
      authorizeAcquisition(db, new URL('https://shop.bücher.test/page')),
    ).rejects.toMatchObject({ code: 'acquisition_unavailable' });
    await expect(
      authorizeAcquisition(db, new URL('https://other.test/page')),
    ).resolves.toBeUndefined();
    await db
      .insertInto('web_acquisition_controls')
      .values({
        domain: '*',
        blocked: true,
        reason: 'test-only',
        actor_id: own.userId,
        updated_at: new Date(),
      })
      .execute();
    await expect(
      authorizeAcquisition(db, new URL('https://other.test/page')),
    ).rejects.toMatchObject({ code: 'acquisition_unavailable' });
  } finally {
    await db.deleteFrom('web_acquisition_controls').where('domain', 'in', domains).execute();
  }
  await expect(
    authorizeAcquisition(db, new URL('https://other.test/page')),
  ).resolves.toBeUndefined();
});

it('fails closed before DNS or transport when the policy store cannot answer', async () => {
  const unavailable = db.withSchema('unavailable_acquisition_policy');
  const dns = vi.fn();
  const send = vi.fn();
  const fetcher = createWebsiteFetcher(dns, send);
  await expect(
    fetcher('https://publisher.test/page', {
      maxBytes: 1024,
      timeoutSeconds: 1,
      redirects: 0,
      contentTypes: ['text/html'],
      authorize: (url) => authorizeAcquisition(unavailable, url),
    }),
  ).rejects.toMatchObject({ code: 'acquisition_unavailable' });
  expect(dns).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('gives a page cited directly and through a followed redirect one source page', async () => {
  const direct = 'https://bücher.example/guides/./best?size=8';
  const token = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc';
  const own = await seed([direct, token]);
  await db
    .updateTable('citations')
    .set({ url_hash: null, canonical_url: null, url_identity_method: 'unresolved' })
    .where('audit_id', '=', own.audit)
    .where('url', '=', token)
    .execute();
  const roster = projectRoster(own.configuration);
  expect(await syncPages(db, own.scope, own.audit, roster)).toEqual([token]);
  const reached = 'https://BÜCHER.example./guides/./best?utm_source=engine&size=8';
  const identity = await resolveCitation(db, own.scope, own.audit, token, reached);
  await syncCitedPages(db, own.scope, own.audit, [identity!.hash]);
  const pages = await db
    .selectFrom('source_pages')
    .select(['canonical_url', 'registrable_domain'])
    .where('project_id', '=', own.projectId)
    .execute();
  expect(pages).toEqual([
    {
      canonical_url: 'https://xn--bcher-kva.example/guides/./best?size=8',
      registrable_domain: 'xn--bcher-kva.example',
    },
  ]);
  const hashes = await db
    .selectFrom('citations')
    .select('url_hash')
    .distinct()
    .where('audit_id', '=', own.audit)
    .execute();
  expect(hashes).toEqual([{ url_hash: identity!.hash }]);
});

it('recovers an expired page lease, ignores old spend and retries a redirect in a later window', async () => {
  const own = await seed();
  await syncPages(db, own.scope, own.audit, projectRoster(own.configuration));
  const page = await db
    .selectFrom('source_pages')
    .select('id')
    .where('project_id', '=', own.projectId)
    .executeTakeFirstOrThrow();
  const now = new Date();
  await db
    .updateTable('source_pages')
    .set({ inspection_state: 'queued', claim_expires_at: new Date(now.getTime() - 1) })
    .where('id', '=', page.id)
    .execute();
  await db
    .insertInto('source_page_inspection_spend')
    .values({
      id: randomUUID(),
      workspace_id: own.workspaceId,
      project_id: own.projectId,
      source_page_id: null,
      spend_kind: 'page',
      units: policy.source_pages.budget_per_window,
      idempotency_key: randomUUID(),
      created_at: new Date(now.getTime() - 25 * 3600000),
    })
    .execute();
  expect(await claimPages(db, own.scope, now)).toHaveLength(1);
  expect(await claimPages(db, own.scope, now)).toEqual([]);
  const token = 'https://redirect.test/long-token';
  expect(await spendRedirect(db, own.scope, token, now)).toBe('charged');
  expect(await spendRedirect(db, own.scope, token, now)).toBe('duplicate');
  const tomorrow = new Date(now.getTime() + 24 * 3600000);
  expect(await spendRedirect(db, own.scope, token, tomorrow)).toBe('charged');
});

it('reads cited pages before organic results, never-read before stale, and skips pages that cannot list you', async () => {
  const urls = [
    'https://publisher.test/stale',
    'https://publisher.test/new',
    'https://publisher.test/fresh',
    'https://rival.test/compare',
    'https://publisher.test/organic',
    'https://publisher.test/failed',
  ];
  const own = await seed(urls);
  await syncPages(db, own.scope, own.audit, projectRoster(own.configuration));
  const ids = new Map(
    (
      await db
        .selectFrom('source_pages')
        .select(['id', 'canonical_url'])
        .where('project_id', '=', own.projectId)
        .execute()
    ).map((row) => [row.canonical_url, row.id]),
  );
  const state = (url: string, values: Record<string, unknown>) =>
    db.updateTable('source_pages').set(values).where('id', '=', ids.get(url)!).execute();
  const now = new Date();
  await state(urls[0]!, { inspection_state: 'stale', recurrence_count: 99 });
  await state(urls[1]!, { inspection_state: 'not_inspected', recurrence_count: 1 });
  await state(urls[2]!, { inspection_state: 'inspected', last_inspected_at: now });
  await state(urls[3]!, { source_class: 'competitor_owned' });
  await state(urls[4]!, { last_cited_at: null, recurrence_count: 50 });
  const failed = await db
    .insertInto('source_page_snapshots')
    .values({
      id: randomUUID(),
      workspace_id: own.workspaceId,
      project_id: own.projectId,
      source_page_id: ids.get(urls[5]!)!,
      audit_id: own.audit,
      requested_url: urls[5]!,
      final_url: urls[5]!,
      body_bytes: 0,
      outcome: 'failed',
      extracted_chars: 0,
      extractor_version: 'test',
      inspector_version: 'test',
      fetched_at: now,
      created_at: now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await state(urls[5]!, { inspection_state: 'failed', latest_snapshot_id: failed.id });
  const claims = await claimPages(db, own.scope, now);
  expect(claims.map((claim) => claim.url)).toEqual([urls[1], urls[0], urls[4]]);
});

it('selects candidate-audit evidence and keeps missing owned relevance explicitly unknown', async () => {
  const own = await seed([
    'https://publisher.test/one',
    'https://publisher.test/two',
    'https://publisher.test/three',
  ]);
  await syncPages(db, own.scope, own.audit, projectRoster(own.configuration));
  const auditTask = await db
    .selectFrom('audit_tasks')
    .select('id')
    .where('audit_id', '=', own.audit)
    .executeTakeFirstOrThrow();
  const snapshotIds: string[] = [];
  for (const [index, claim] of (await claimPages(db, own.scope)).entries()) {
    const page = extractSourcePage(
      Buffer.from(`<h1>Acme pricing</h1><p>${'Acme pricing is measured. '.repeat(60)}</p>`),
    );
    const snapshot = await recordInspection(db, own.task, {
      scope: own.scope,
      pageId: claim.id,
      lease: claim.lease,
      fetch: inspectedFetch(claim.url),
      auditId: own.audit,
      roster: projectRoster(own.configuration),
      extracted: page,
      assessment: assessPage(page, own.configuration),
    });
    snapshotIds.push(snapshot!);
    await db
      .insertInto('content_differentiation_candidates')
      .values({
        id: randomUUID(),
        workspace_id: own.workspaceId,
        project_id: own.projectId,
        audit_id: own.audit,
        audit_task_id: auditTask.id,
        source_page_id: claim.id,
        query_text: 'Acme pricing',
        rank: index + 1,
        result_title: 'Result',
        search_context: '{}',
        created_at: new Date(),
      })
      .execute();
    const original = await db
      .selectFrom('source_page_snapshots')
      .selectAll()
      .where('id', '=', snapshot!)
      .executeTakeFirstOrThrow();
    const laterAudit = await fixtures.audit(own);
    await db
      .insertInto('source_page_snapshots')
      .values({
        ...original,
        id: randomUUID(),
        audit_id: laterAudit,
        fetched_at: new Date(Date.now() + 1000),
        evidence_passages: JSON.stringify(original.evidence_passages),
        page_facts: JSON.stringify(original.page_facts),
        redirect_chain: JSON.stringify(original.redirect_chain),
        redacted_headers: JSON.stringify(original.redacted_headers),
      })
      .execute();
  }
  await refreshDifferentiation(db, own.scope, own.audit, []);
  const report = record(
    (
      await db
        .selectFrom('content_differentiation_reports')
        .select('report')
        .where('audit_task_id', '=', auditTask.id)
        .executeTakeFirstOrThrow()
    ).report,
  );
  expect(report.state).toBe('insufficient_evidence');
  expect(record(report.provenance).snapshot_ids).toEqual(snapshotIds.sort());
  expect(record(report.provenance).inspected_page_count).toBe(3);
  const unrelatedAudit = await fixtures.audit(own);
  const pageIds = (
    await db
      .selectFrom('source_pages')
      .select('id')
      .where('project_id', '=', own.projectId)
      .execute()
  ).map((row) => row.id);
  await refreshDifferentiation(db, own.scope, unrelatedAudit, [pageIds[0]!]);
  const historical = record(
    (
      await db
        .selectFrom('content_differentiation_reports')
        .select('report')
        .where('audit_task_id', '=', auditTask.id)
        .executeTakeFirstOrThrow()
    ).report,
  );
  expect(record(historical.provenance).selected_result_count).toBe(3);
  const foreign = await fixtures.tenant();
  await refreshDifferentiation(
    db,
    { workspaceId: foreign.workspaceId, projectId: own.projectId },
    own.audit,
    [],
  );
  expect(
    await db
      .selectFrom('content_differentiation_reports')
      .select('id')
      .where('audit_task_id', '=', auditTask.id)
      .execute(),
  ).toHaveLength(1);
});

it('replaces URL format evidence with page evidence and preserves stronger publisher declarations', async () => {
  const own = await seed(['https://publisher.test/best-tools']);
  await syncPages(db, own.scope, own.audit, projectRoster(own.configuration));
  const claim = (await claimPages(db, own.scope))[0]!;
  const persist = async (html: string, lease: Date | null) => {
    const page = extractSourcePage(Buffer.from(html));
    await recordInspection(db, own.task, {
      scope: own.scope,
      pageId: claim.id,
      lease,
      fetch: inspectedFetch(claim.url),
      auditId: own.audit,
      roster: projectRoster(own.configuration),
      extracted: page,
      assessment: assessPage(page, own.configuration),
    });
  };
  await persist(
    '<script type="application/ld+json">{"@type":"Article"}</script><h1>Spring notes</h1>',
    claim.lease,
  );
  await persist('<h1>Best tools reviewed</h1>', null);
  await persist('<h1>Notes</h1>', null);
  expect(
    await db
      .selectFrom('source_pages')
      .select(['page_format', 'page_format_method'])
      .where('id', '=', claim.id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ page_format: 'article', page_format_method: 'structured_data' });
  await persist(
    '<script type="application/ld+json">{"@type":"ItemList"}</script><h1>Best tools</h1>',
    null,
  );
  expect(
    (
      await db
        .selectFrom('source_pages')
        .select('page_format')
        .where('id', '=', claim.id)
        .executeTakeFirstOrThrow()
    ).page_format,
  ).toBe('listicle');
});
