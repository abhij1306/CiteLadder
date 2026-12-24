import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { asOwner, testDatabase } from './support.ts';
import { VisibilityFixtures } from './visibility-fixtures.ts';
import { auditTenant, auditTestKey, claimAsWorker } from './audit-fixtures.ts';
import { createAudits } from '../src/audits/creation.ts';
import { auditInput } from '../src/audits/inputs.ts';
import { auditRuntime } from '../src/audits/config.ts';
import { AuditQueue } from '../src/queue/audit-queue.ts';
import { loadExecutionContext } from '../src/audits/execution-context.ts';
import {
  persistExecutionSuccess,
  persistAnswerFailure,
  type ExecutionResult,
} from '../src/audits/result-persistence.ts';
import { executeAnswer } from '../src/answer-engines/execute.ts';
import { pauseRefused } from '../src/audits/surfaces/refusals.ts';
import { OUT_OF_CREDIT_CODE } from '../src/providers/out-of-credit.ts';
import { ProviderError } from '../src/providers/errors.ts';
import { record } from '../src/db/json.ts';
import { deriveExecution } from '../src/audits/derivation.ts';
import { finalizeAudit } from '../src/audits/finalization.ts';

const db = testDatabase(),
  fixtures = new VisibilityFixtures(db),
  runtime = auditRuntime({});
const queue = new AuditQueue(db, 120),
  tasks: string[] = [];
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
async function seed() {
  const t = await auditTenant(db, fixtures);
  const [auditId] = await createAudits(
    db,
    t.workspaceId,
    auditInput.parse({ project_id: t.projectId, prompt_set_id: t.setId, engines: ['chatgpt'] }),
    {},
    runtime,
  );
  const [claimed] = await claimAsWorker(db, queue, 1, { workspaceId: t.workspaceId, auditId });
  const running = await queue.markRunning(claimed!, 'worker');
  const context = await loadExecutionContext(
    db,
    running!.task,
    'worker',
    runtime,
    auditTestKey,
    new Date(),
  );
  tasks.push(context!.task.id);
  return { ...t, auditId, context: context! };
}
const result: ExecutionResult = {
  logical_engine: 'chatgpt',
  transport_provider: 'openai',
  transport_model: 'gpt-5-mini',
  answer_text: 'Acme Running suits road use.',
  search_used: true,
  search_events: [],
  citations: [],
  retrieved_sources: [],
  finish_reason: 'stop',
  raw_finish_reason: 'completed',
  latency_ms: 30,
  provider_metadata: { query_text_available: false },
  normalized_usage: {
    uncached_input_tokens: 10,
    cached_input_tokens: 0,
    output_tokens: 5,
    reasoning_tokens: null,
    total_tokens: 15,
    web_search_requests: 1,
    provider_cost_microusd: null,
  },
};
type Refusal = { rotated: boolean; paused: boolean; code?: string };
describe('atomic audit execution persistence', () => {
  it('commits evidence and the terminal queue state once', async () => {
    const t = await seed();
    const response = {
      ...result,
      transport_model: t.context.task.transport_model,
      citations: [
        {
          ordinal: 0,
          url: 'https://www.google.com/search?ibp=oshop&q=acme',
          title: 'Acme',
          domain: 'www.google.com',
          start_index: null,
          end_index: null,
          cited_text: '',
        },
      ],
      retrieved_sources: [
        {
          ordinal: 0,
          url: 'https://www.review.example/best',
          title: 'Best',
          domain: 'review.example',
        },
        {
          ordinal: 1,
          url: 'https://www.bing.com/search?q=acme',
          title: 'acme - Search',
          domain: 'bing.com',
        },
      ],
    };
    const derive = deriveExecution;
    const artifactId = await persistExecutionSuccess(
      db,
      t.context.task,
      'worker',
      response,
      derive,
    );
    expect(artifactId).toBeTruthy();
    expect(
      await persistExecutionSuccess(db, t.context.task, 'worker', response, derive),
    ).toBeNull();
    const artifact = await db
      .selectFrom('raw_response_artifacts')
      .selectAll()
      .where('id', '=', artifactId!)
      .executeTakeFirstOrThrow();
    expect(record(artifact.usage)).toMatchObject({
      search_requests: 1,
      reasoning_tokens: null,
      total_output_tokens: 5,
    });
    const read = await db
      .selectFrom('retrieved_sources as source')
      .innerJoin('response_analyses as analysis', 'analysis.id', 'source.analysis_id')
      .select(['source.url', 'source.domain', 'analysis.retrieval_observed'])
      .where('source.artifact_id', '=', artifactId!)
      .execute();
    expect(read).toEqual([
      {
        url: 'https://www.review.example/best',
        domain: 'review.example',
        retrieval_observed: true,
      },
    ]);
    const attempt = await db
      .selectFrom('provider_attempts')
      .selectAll()
      .where('task_id', '=', t.context.task.id)
      .execute();
    expect(
      await db
        .selectFrom('citations')
        .select('url')
        .where('artifact_id', '=', artifactId!)
        .execute(),
    ).toEqual([]);
    expect(attempt).toHaveLength(1);
    expect(attempt[0]).toMatchObject({ artifact_id: artifactId, attempt_number: 1 });
    const task = await db
      .selectFrom('audit_tasks')
      .selectAll()
      .where('id', '=', t.context.task.id)
      .executeTakeFirstOrThrow();
    expect(task).toMatchObject({
      status: 'succeeded',
      lease_owner: null,
      attempt_count: 1,
      result_artifact_id: artifactId,
    });
    const projection = await db
      .selectFrom('execution_cost_projections')
      .selectAll()
      .where('task_id', '=', task.id)
      .executeTakeFirstOrThrow();
    expect(projection).toMatchObject({
      raw_response_artifact_id: artifactId,
      attempt_count: 1,
      search_requests: 1,
    });
    const analysis = await db
      .selectFrom('response_analyses')
      .selectAll()
      .where('task_id', '=', task.id)
      .executeTakeFirstOrThrow();
    expect(analysis).toMatchObject({
      artifact_id: artifactId,
      workspace_id: t.workspaceId,
      brand_mentioned: true,
    });
    expect(record(analysis.score)).toMatchObject({
      brand_injected_in_search: null,
      search_query_text_available: false,
    });
    expect(
      await db
        .selectFrom('brand_mentions')
        .select(['artifact_id', 'analysis_id'])
        .where('analysis_id', '=', analysis.id)
        .execute(),
    ).toEqual([{ artifact_id: artifactId, analysis_id: analysis.id }]);
  });
  it('rolls back raw evidence when analysis cannot commit, and discards a stale worker result', async () => {
    const t = await seed(),
      response = { ...result, transport_model: t.context.task.transport_model };
    await expect(
      persistExecutionSuccess(db, t.context.task, 'worker', response, async () => {
        throw new Error('analysis failed');
      }),
    ).rejects.toThrow('analysis failed');
    expect(
      await db
        .selectFrom('raw_response_artifacts')
        .select('id')
        .where('task_id', '=', t.context.task.id)
        .execute(),
    ).toHaveLength(0);
    await db
      .updateTable('audit_tasks')
      .set({ lease_owner: 'replacement' })
      .where('id', '=', t.context.task.id)
      .execute();
    expect(
      await persistExecutionSuccess(db, t.context.task, 'worker', response, async () => {}),
    ).toBeNull();
    expect(
      await db
        .selectFrom('provider_attempts')
        .select('id')
        .where('task_id', '=', t.context.task.id)
        .execute(),
    ).toHaveLength(0);
  });
  it('parks the retry for a timeout, then records the refused last attempt', async () => {
    const t = await seed();
    const failure = await persistAnswerFailure(
      db,
      t.context.task,
      'worker',
      new ProviderError('timeout', true),
      runtime,
      { called: true },
    );
    expect(failure).toEqual({ retry: true, attempt: 1 });
    await db
      .updateTable('audit_tasks')
      .set({ available_at: new Date(0) })
      .where('id', '=', t.context.task.id)
      .execute();
    await db
      .updateTable('audit_tasks')
      .set({
        status: 'running',
        lease_owner: 'worker',
        lease_expires_at: new Date(Date.now() + 120000),
      })
      .where('id', '=', t.context.task.id)
      .execute();
    await persistAnswerFailure(
      db,
      t.context.task,
      'worker',
      new ProviderError('auth_failure'),
      runtime,
      { called: true },
    );
  });
  it.each([
    { rotated: false, paused: true },
    { rotated: true, paused: false },
    { rotated: false, paused: true, code: OUT_OF_CREDIT_CODE },
  ] as Refusal[])(
    'pauses a refused credential: rotated $rotated, $code -> $paused',
    async ({ rotated, paused, code = 'auth_failure' }) => {
      const t = await seed();
      await db
        .updateTable('provider_connections')
        .set({ credential_revision: rotated ? randomUUID() : t.context.revision })
        .where('id', '=', t.connectionId)
        .execute();
      await pauseRefused(
        {
          db,
          owner: t.owner,
          runtime,
          now: () => new Date(),
          executeAnswer,
          derivation: async () => deriveExecution,
          send: async () => {
            throw new Error('a stored key needs no probe');
          },
        },
        new ProviderError(code),
        t.context,
      );
      const reason = code === 'auth_failure' ? 'auth' : 'provider_account';
      const connection = await db
        .selectFrom('provider_connections')
        .select('pause_reason')
        .where('id', '=', t.connectionId)
        .executeTakeFirstOrThrow();
      expect(connection.pause_reason).toBe(paused ? reason : '');
    },
  );
  it('records no attempt for a pre-call rejection', async () => {
    const t = await seed();
    expect(
      await persistAnswerFailure(
        db,
        t.context.task,
        'worker',
        new ProviderError('provider_connection_missing'),
        runtime,
        { called: false },
      ),
    ).toEqual({ retry: false, attempt: 0 });
    expect(
      await db
        .selectFrom('provider_attempts')
        .select('id')
        .where('task_id', '=', t.context.task.id)
        .execute(),
    ).toEqual([]);
  });
  it('finalizes actual slot coverage once and retains source IDs in run and prompt metrics', async () => {
    const t = await seed();
    await persistExecutionSuccess(
      db,
      t.context.task,
      'worker',
      { ...result, transport_model: t.context.task.transport_model },
      deriveExecution,
    );
    expect(await finalizeAudit(db, t.workspaceId, t.auditId, async () => {})).toBeNull();
    await db
      .updateTable('audit_tasks')
      .set({ status: 'failed', error_code: 'timeout', completed_at: new Date() })
      .where('audit_id', '=', t.auditId)
      .where('id', '!=', t.context.task.id)
      .execute();
    const metric = await finalizeAudit(db, t.workspaceId, t.auditId, async () => {});
    expect(metric).toMatchObject({ total_completed: 1, total_failed: 2 });
    expect(record(record(metric!.metrics).coverage)).toEqual({
      requested: 3,
      completed: 1,
      failed: 2,
      not_run: 0,
      unavailable: 0,
      rate: 1 / 3,
    });
    expect(record(record(metric!.metrics).all)).toMatchObject({
      cohort: 'all',
      total_completed: 1,
      coverage: { requested: 3, completed: 1 },
    });
    const analysis = await db
      .selectFrom('response_analyses')
      .selectAll()
      .where('task_id', '=', t.context.task.id)
      .executeTakeFirstOrThrow();
    expect(metric!.source_analysis_ids).toEqual([analysis.id]);
    expect(metric!.source_artifact_ids).toEqual([analysis.artifact_id]);
    expect(analysis).toMatchObject({
      first_named_kind: 'brand',
      first_named_name: 'Acme Running',
      brand_first_offset: 0,
    });
    expect(record(metric!.metrics).win_tally).toEqual({
      answers: 1,
      first: { 'Acme Running': 1 },
    });
    const prompt = await db
      .selectFrom('prompt_metric_snapshots')
      .selectAll()
      .where('audit_id', '=', t.auditId)
      .executeTakeFirstOrThrow();
    expect(prompt).toMatchObject({
      evidence_coverage: 0.3333,
      previous_score: null,
      decline_confirmed: false,
      source_artifact_ids: [analysis.artifact_id],
    });
    expect(
      (
        await db
          .selectFrom('audits')
          .select('status')
          .where('id', '=', t.auditId)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe('partially_completed');
    expect(await finalizeAudit(db, t.workspaceId, t.auditId, async () => {})).toBeNull();
    const foreign = await auditTenant(db, fixtures);
    expect(await finalizeAudit(db, foreign.workspaceId, t.auditId, async () => {})).toBeNull();
    const firstNamed = (kind: string | null, name: string | null) =>
      db
        .updateTable('response_analyses')
        .set({ first_named_kind: sql<string>`${kind}`, first_named_name: name })
        .where('id', '=', analysis.id)
        .executeTakeFirstOrThrow();
    await expect(firstNamed(null, null)).rejects.toMatchObject({ code: '23502' });
    await expect(firstNamed('none', 'Acme Running')).rejects.toMatchObject({ code: '23514' });
    await expect(firstNamed('other', 'Acme Running')).rejects.toMatchObject({ code: '23514' });
    await expect(firstNamed('competitor', 'Rival')).resolves.toMatchObject({
      numUpdatedRows: 1n,
    });
  });
});
