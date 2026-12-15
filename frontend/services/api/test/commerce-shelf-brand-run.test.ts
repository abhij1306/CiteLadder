import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { testDatabase } from './support.ts';
import { VisibilityFixtures } from './visibility-fixtures.ts';
import { cleanupShelf, shelfAudit } from './commerce-shelf-support.ts';
import { AuditQueue } from '../src/queue/audit-queue.ts';
import { persistExecutionSuccess, type ExecutionResult } from '../src/audits/result-persistence.ts';
import { prepareShelfExecution } from '../src/commerce/shelf.ts';
import { auditProjections } from '../src/audits/projections.ts';

const db = testDatabase(),
  fixtures = new VisibilityFixtures(db);
const tasks: string[] = [],
  workspaces: string[] = [];
afterEach(() => cleanupShelf(db, fixtures, { tasks, workspaces }));
afterAll(async () => {
  await db.destroy();
});

describe('shopping prompts in a brand run', () => {
  it('measures a shopping prompt fully in a brand run and counts it in the prompt figures', async () => {
    const { t, product, auditId } = await shelfAudit(db, fixtures, workspaces, {
      repetitions: 1,
      auditScope: 'brand',
    });
    const queue = new AuditQueue(db, 120),
      [claim] = await queue.claim('shelf-worker', 1, { workspaceId: t.workspaceId, auditId });
    const running = await queue.markRunning(claim!, claim!.lease_owner);
    const task = running!.task;
    tasks.push(task.id);
    await db
      .updateTable('audit_prompt_snapshots')
      .set({ cohort: 'commerce' })
      .where('workspace_id', '=', t.workspaceId)
      .where('audit_id', '=', auditId)
      .execute();
    const result: ExecutionResult = {
      logical_engine: 'chatgpt',
      transport_provider: 'openai',
      transport_model: task.transport_model,
      answer_text:
        '1. Acme Frozen road shoe $12.50\n2. New rival option https://rival.example/products/new',
      search_used: false,
      search_events: [],
      finish_reason: 'stop',
      raw_finish_reason: 'stop',
      latency_ms: 1,
      provider_metadata: {},
      retrieved_sources: null,
      citations: [],
      normalized_usage: {
        uncached_input_tokens: null,
        cached_input_tokens: null,
        output_tokens: null,
        reasoning_tokens: null,
        total_tokens: null,
        web_search_requests: null,
        provider_cost_microusd: null,
      },
    };
    const derive = await prepareShelfExecution(db, task, result, {
      model: 'fixture',
      resolve: async () => ({
        recommendations: [
          { span: 0, title: 'Frozen road shoe', brand: 'Acme' },
          { span: 1, title: 'New rival', product_url: 'https://rival.example/products/new' },
        ],
      }),
    });
    const artifactId = await persistExecutionSuccess(db, task, claim!.lease_owner, result, derive);
    await db.transaction().execute((trx) => derive(trx, task, running!.audit, artifactId!));
    const observations = await db
      .selectFrom('commerce_recommendation_observations')
      .select(['classification', 'product_id', 'target_kind'])
      .where('workspace_id', '=', t.workspaceId)
      .where('audit_id', '=', auditId)
      .orderBy('rank')
      .execute();
    expect(observations).toEqual([
      { classification: 'owned', product_id: product.id, target_kind: 'category' },
      { classification: 'ai_observed_competitor', product_id: null, target_kind: 'category' },
    ]);
    await auditProjections(db, null, {}).finalize(t.workspaceId, auditId);
    const shelf = await db
      .selectFrom('commerce_shelf_snapshots')
      .select(['product_visibility', 'successful_execution_count'])
      .where('workspace_id', '=', t.workspaceId)
      .where('audit_id', '=', auditId)
      .execute();
    expect(shelf).toEqual([{ product_visibility: 1, successful_execution_count: 1 }]);
    const prompts = await db
      .selectFrom('prompt_metric_snapshots')
      .select(['prompt_id', 'cohort'])
      .where('workspace_id', '=', t.workspaceId)
      .where('audit_id', '=', auditId)
      .execute();
    expect(prompts).toEqual([{ prompt_id: t.promptId, cohort: 'commerce' }]);
  });
});
