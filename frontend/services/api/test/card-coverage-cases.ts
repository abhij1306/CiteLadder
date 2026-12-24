import { addDays } from '../src/calendar-days.ts';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import type { Json } from '../src/agent/contracts.ts';
import type { ChangeKind } from '../src/changes/kinds.ts';
import * as actionCommands from '../src/commands/actions.ts';
import type { Database } from '../src/db/database.ts';
import { WorkspaceScope } from '../src/db/workspace-scope.ts';
import { savedProject } from '../src/search-intelligence/reviews.ts';
import { addMarket } from '../src/projects/markets.ts';
import { revision } from './action-support.ts';
import { auditTenant } from './audit-fixtures.ts';
import type { KindScope } from './change-kind-cases.ts';
import { kindCases } from './change-kind-cases.ts';
import { actionRow, opportunityRow } from './opportunity-fixtures.ts';
import { candidate, topic } from './prompt-fixtures.ts';
import type { SiteFixtures } from './site-health-fixtures.ts';

const daysAgo = (days: number) => addDays(new Date().toISOString().slice(0, 10), -days);

type Payload = Record<string, Json>;
type Arranged = Readonly<{ scope: KindScope; payload: Payload }>;
type Shown = string | Readonly<{ internal: string }>;
export type CardCoverage = Readonly<{
  arrange?: () => Promise<Arranged>;
  payloads?: (arranged: Arranged) => Promise<Payload[]> | Payload[];
  shown?: Readonly<Record<string, Shown>>;
}>;

const PROMPT = 'Which running shoes suit road use?';
const PAGE = 'https://example.test/a';
const RACE_CHECK = { internal: 'refuses the confirm when the record changed since the card' };
const PLAN_CHECK = { internal: 'refuses the confirm when the plan the card shows changed' };
const UNSAVED = { internal: 'read from the request and dropped, never saved' };
const PROMPT_DETAILS = {
  theme: 'Grip',
  intent: 'compare soles',
  buyer_stage: 'consideration',
  persona: 'Marathon runner',
  cohort: 'comparison',
};

export function cardCoverage(
  db: Database,
  fixtures: SiteFixtures,
): Record<ChangeKind, CardCoverage> {
  const promptIn = (scope: KindScope) =>
    db
      .selectFrom('prompts')
      .innerJoin('prompt_sets', 'prompt_sets.id', 'prompts.prompt_set_id')
      .select(['prompts.id', 'prompts.prompt_set_id as setId'])
      .where('prompt_sets.project_id', '=', scope.projectId)
      .executeTakeFirstOrThrow();
  async function brazil(scope: KindScope) {
    const markets = await addMarket(db, scope, {
      country_code: 'BR',
      language_code: 'pt',
      label: 'Brazil team',
    });
    return markets.find((market) => market.country_code === 'BR')!.id;
  }
  async function ownedSite(scope: KindScope) {
    const workspace = new WorkspaceScope(scope.workspaceId);
    const saved = await savedProject(db, { workspace, projectId: scope.projectId });
    return saved.targets[0]!.identity;
  }
  async function earlierRun(scope: KindScope) {
    const stored = await db
      .selectFrom('provider_connections')
      .select(['id', 'credential_revision'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('transport_provider', '=', 'dataforseo')
      .executeTakeFirstOrThrow();
    const id = randomUUID();
    const at = new Date('2026-11-12T13:14:00Z');
    await db
      .insertInto('search_intelligence_runs')
      .values({
        id,
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        actor_user_id: scope.userId,
        connection_id: stored.id,
        connection_revision: stored.credential_revision,
        account_identity: 'own',
        credential_source: 'byok',
        status: 'succeeded',
        action: 'analysis',
        idempotency_key: id,
        frozen_scope: '{}',
        call_plan: '[]',
        reused_datasets: '[]',
        pricing_version: 'test',
        estimated_cost_usd: '0',
        planned_calls: 0,
        completed_calls: 0,
        planned_rows: 0,
        received_rows: 0,
        uncertain_calls: 0,
        error_code: '',
        error_detail: '',
        expires_at: at,
        confirmed_at: at,
        created_at: at,
        updated_at: at,
      })
      .execute();
    return id;
  }
  const scheduleTerms = async (scope: KindScope) => ({
    prompt_set_id: (await promptIn(scope)).setId,
    audit_scope: 'brand',
    cadence: 'every_n_minutes',
    interval_minutes: 180,
    timezone: 'Europe/Paris',
    engines: ['chatgpt'],
    market_ids: [null, await brazil(scope)],
    repetitions: 2,
    benchmark_mode: 'controlled_localized',
    enabled: false,
    next_run_at: '2027-03-04T05:06:00Z',
  });
  const scheduleShown = (root: string) => ({
    [`${root}.prompt_set_id`]: 'Prompt set: Set',
    [`${root}.audit_scope`]: 'Type: Brand prompts',
    [`${root}.cadence`]: 'Every 3 hours',
    [`${root}.interval_minutes`]: 'Every 3 hours',
    [`${root}.market_ids[]`]: 'Brazil team',
    [`${root}.enabled`]: 'Paused',
    [`${root}.next_run_at`]: 'None while paused',
  });

  async function declaration() {
    vi.spyOn(actionCommands, 'declareAction').mockResolvedValue({
      declaration: { id: randomUUID() },
    } as never);
    const t = await auditTenant(db, fixtures);
    const scope = { workspace_id: t.workspaceId, project_id: t.projectId };
    const action = actionRow(scope, {
      group_key: randomUUID(),
      target_kind: 'page',
      target_label: PAGE,
    });
    await db.insertInto('actions').values(action).execute();
    const page = (url: string) => ({
      analysis_id: randomUUID(),
      artifact_id: randomUUID(),
      site_url_id: randomUUID(),
      url,
      title: '',
      h1: '',
      description: '',
      excerpt: '',
      page_kind: 'guide',
      contextual_inbound: 0,
      links_complete: true,
      eligible_target: true,
      extractor_version: 'test',
    });
    const link = {
      id: randomUUID(),
      source: page(PAGE),
      target: page('https://example.test/b'),
      anchor: 'trail shoes',
      usefulness: 0.9,
      action_id: action.id,
      action_status: 'open',
    };
    await db
      .insertInto('opportunities')
      .values(
        opportunityRow(scope, {
          rule_id: 'site_contextual_links',
          opportunity_type: 'site',
          severity: 'medium',
          target_key: PAGE,
          action_id: action.id,
          evidence: JSON.stringify({ recommendations: [link] }),
        }),
      )
      .execute();
    return {
      scope: t,
      payload: {
        action_id: action.id,
        declaration: {
          recommendation_ids: [link.id],
          output_revision_id: await revision(db, t.workspaceId, t.projectId, action.id),
          declared_implemented_at: '2026-01-02T03:04:05Z',
          deployment_reference: 'release-42',
        },
      },
    };
  }

  return {
    add_prompts: {
      payloads: async ({ scope, payload }) => [
        {
          ...payload,
          prompts: [
            {
              text: 'Which shoes grip mud?',
              ...PROMPT_DETAILS,
              enabled: false,
              topic_id: await topic(db, scope.projectId, 'Road'),
            },
          ],
        },
      ],
      shown: {
        prompt_set_id: 'Prompt set: Set',
        'prompts[].topic_id': 'topic: Road',
        'prompts[].enabled': 'not asked in audits',
      },
    },
    update_prompts: {
      payloads: async ({ scope, payload }) => [
        payload,
        {
          kind: 'topic',
          topic_id: await topic(db, scope.projectId, 'Road'),
          prompt_ids: [(await promptIn(scope)).id],
        },
      ],
      shown: {
        kind: 'File 1 prompt under a topic',
        status: 'Archive 1 prompt',
        'groups[].prompt_set_id': { internal: 'locates the prompts the card lists' },
        'groups[].prompt_ids[]': PROMPT,
        topic_id: 'Topic: Road',
        'prompt_ids[]': PROMPT,
      },
    },
    update_prompt_text: {
      payloads: ({ payload }) => [{ ...payload, intent: 'compare soles' }],
      shown: { prompt_id: `text, now: ${PROMPT}`, topic_id: 'Topic, after: Road' },
    },
    create_topic: { payloads: ({ payload }) => [{ ...payload, description: 'Off-road running' }] },
    rename_topic: { shown: { topic_id: 'Now: Trail' } },
    confirm_topics: {
      payloads: async ({ scope, payload }) => [
        {
          ...payload,
          create: [{ name: 'Track', offerings: ['Spikes'] }],
          rename: [{ id: await topic(db, scope.projectId, 'Road'), name: 'Street' }],
        },
      ],
      shown: { 'rename[].id': 'Rename, now: Road', 'delete[]': 'Delete: Trail' },
    },
    create_prompt_set: {
      payloads: ({ payload }) => [{ ...payload, description: 'Off-road prompts' }],
    },
    rename_prompt_set: {
      payloads: ({ payload }) => [{ ...payload, description: 'Off-road prompts' }],
      shown: { prompt_set_id: 'Prompt set: Set' },
    },
    delete_prompt_set: { shown: { prompt_set_id: 'Prompt set: Set' } },
    delete_prompts: { shown: { 'prompt_ids[]': PROMPT } },
    review_prompt_candidates: {
      payloads: async ({ scope, payload }) => {
        const { setId } = await promptIn(scope);
        const { run_id: runId } = await db
          .selectFrom('prompt_candidates')
          .select('run_id')
          .where('prompt_set_id', '=', setId)
          .executeTakeFirstOrThrow();
        const rejected = await candidate(
          db,
          { workspaceId: scope.workspaceId, setId, runId },
          'Which shoes are cheapest?',
        );
        return [{ ...payload, reject_ids: [rejected] }];
      },
      shown: {
        prompt_set_id: 'Prompt set: Set',
        'accept_ids[]': 'Track: Which trail shoes last?',
        'reject_ids[]': 'Reject: Which shoes are cheapest?',
      },
    },
    generate_prompts: {
      payloads: async ({ scope, payload }) => {
        const [trail, track] = [
          await topic(db, scope.projectId, 'Trail'),
          await topic(db, scope.projectId, 'Track'),
        ];
        await fixtures.competitor(scope.projectId, { name: 'Rival' });
        const request = (more: Payload): Payload => ({
          ...payload,
          request: { count: 12, ...more },
        });
        return [
          request({
            topic_ids: [trail],
            run_context: 'Mention wet rock',
            distribution: {
              branded_share: 0.125,
              comparison_share: 0.25,
              intent_mix: { informational: 41, commercial: 32, transactional: 27 },
              personas: ['Marathon runner'],
            },
            seed_source: 'search_console',
            seed_query_ids: ['00000000-0000-4000-8000-000000000001'],
          }),
          request({ topic_id: track, cohort: 'comparison' }),
          request({ mode: 'brand', count: 3 }),
        ];
      },
      shown: {
        prompt_set_id: 'Prompt set: Set',
        'request.count': 'Suggest 12 prompts',
        'request.topic_ids[]': 'Topic: Trail',
        'request.topic_id': 'Topic: Track',
        'request.mode': 'Cohort: brand prompts',
        'request.cohort': 'Cohort: comparison',
        'request.distribution.branded_share': '12.5% branded',
        'request.distribution.comparison_share': '25% comparison',
        'request.seed_source': 'Based on: search console',
        'request.seed_query_ids[]': 'A search query that is no longer available',
      },
    },
    delete_topic: { shown: { topic_id: 'Topic: Trail' } },
    update_project: {
      arrange: () => kindCases(db, fixtures).update_brand_profile.arrange(),
      payloads: () => [
        {
          name: 'Acme shoes',
          brand_name: 'Acme Trail',
          website_url: 'https://acme-trail.example/',
          industry: 'Footwear',
          subindustry: 'Trail footwear',
          primary_market: 'GB',
          country_code: 'BR',
          language_code: 'pt',
          benchmark_mode: 'forced_grounded',
          default_repetitions: 2,
          brand: { aliases: ['Acme T'] },
          owned_domains: ['acme-trail.example'],
          unintended_domains: ['acme-paint.example'],
          entity_matching: [
            {
              name: 'Acme Trail',
              mode: 'context_required',
              context_terms: ['running'],
              exclusion_phrases: ['acme paint'],
            },
          ],
        },
      ],
    },
    add_competitor: {
      payloads: ({ payload }) => [{ ...payload, aliases: ['Rvl'], domains: ['rival.example'] }],
    },
    review_competitor_suggestion: {
      shown: { suggestion_id: 'Competitor: Trail Co', decision: 'Hide a competitor suggestion' },
    },
    update_competitor: {
      payloads: ({ payload }) => [{ ...payload, aliases: ['Rvl'], domains: ['rival.example'] }],
      shown: { competitor_id: 'Competitor: Rival' },
    },
    remove_competitor: { shown: { competitor_id: 'Competitor: Rival' } },
    add_market: { payloads: ({ payload }) => [{ ...payload, label: 'Brazil team' }] },
    remove_market: { shown: { market_id: 'Market: Brazil · Portuguese' } },
    refresh_logos: {},
    launch_audit: {
      payloads: async ({ scope }) => {
        const { id, setId } = await promptIn(scope);
        const request = {
          prompt_set_id: setId,
          engines: ['chatgpt'],
          repetitions: 2,
          market_ids: [null, await brazil(scope)],
          benchmark_mode: 'controlled_localized',
          audit_scope: 'brand',
          random_seed: '424242',
        };
        return [{ request }, { request: { ...request, prompt_ids: [id] } }];
      },
      shown: {
        'request.prompt_set_id': 'Prompt set: Set',
        'request.prompt_ids[]': `Prompt: ${PROMPT}`,
        'request.market_ids[]': 'Brazil team',
        'request.repetitions': 'Repetitions: 2',
        'request.audit_scope': { internal: 'a commerce audit adds the row “Type”' },
        'request.max_attempts': 'in at most 12 provider attempts',
      },
    },
    cancel_audit: { shown: { audit_id: 'Status: queued' } },
    schedule: {
      payloads: async ({ scope }) => [{ schedule: await scheduleTerms(scope) }],
      shown: { ...scheduleShown('schedule'), 'schedule.repetitions': 'Repetitions: 2' },
    },
    rerun_audit_failures: {
      payloads: async ({ scope, payload }) => {
        const task = await db
          .selectFrom('audit_tasks')
          .select(['id', 'prompt_snapshot_id'])
          .where('workspace_id', '=', scope.workspaceId)
          .orderBy('repetition')
          .executeTakeFirstOrThrow();
        const { id } = await promptIn(scope);
        const filtered = (filter: Payload): Payload => ({ ...payload, filter });
        return [
          filtered({ task_ids: [task.id] }),
          filtered({ provider: 'openai', engine: 'chatgpt', prompt_id: id }),
        ];
      },
      shown: {
        audit_id: 'Status: failed',
        'filter.prompt_id': `Prompt: ${PROMPT}`,
        'filter.task_ids[]': `Failed answer: chatgpt, repetition 1: ${PROMPT}`,
      },
    },
    update_audit_schedule: {
      payloads: async ({ scope, payload }) => [{ ...payload, changes: await scheduleTerms(scope) }],
      shown: {
        ...scheduleShown('changes'),
        schedule_id: 'Runs, now: daily',
        'changes.repetitions': 'Repetitions, after: 2',
        'changes.enabled': 'State, after: Paused',
      },
    },
    delete_audit_schedule: { shown: { schedule_id: 'Cadence: daily' } },
    run_probe: { shown: { fingerprint: PLAN_CHECK } },
    set_probe_schedule: { shown: { fingerprint: PLAN_CHECK } },
    rename_objection_group: { shown: { group_id: 'Now: Price' } },
    merge_objection_groups: { shown: { group_id: 'Merge: Price', into_id: 'Into: Fit' } },
    delete_objection_group: { shown: { group_id: 'Group: Price' } },
    start_crawl: {
      payloads: () => [{ robots: 'ignore' }],
      shown: { robots: 'robots.txt: Ignored' },
    },
    cancel_crawl: { shown: { crawl_id: 'Crawl started: 20' } },
    set_crawl_schedule: { shown: { enabled: 'Crawl the site weekly' } },
    rerun_page: {},
    mark_issue_group_fixed: {
      shown: { crawl_id: 'Crawl started: 20', group_id: 'Issue: Sitemap ' },
    },
    rerun_issue_group: { shown: { crawl_id: 'Crawl started: 20', group_id: 'Issue: Sitemap ' } },
    start_link_analysis: { shown: { crawl_id: 'Crawl started: 20' } },
    cancel_link_analysis: { shown: { analysis_id: 'Status: queued' } },
    update_action_status: {
      shown: { action_id: `Action: ${PAGE}`, status: 'Decline an Action' },
    },
    declare_implemented: {
      arrange: declaration,
      shown: {
        action_id: `Action: ${PAGE}`,
        'declaration.recommendation_ids[]': `Internal link: ${PAGE} to https://example.test/b, as “trail shoes”`,
        'declaration.output_revision_id': 'Document: Page edits, revision 1',
        'declaration.declared_implemented_at': 'Live since: 2026-01-02 03:04 UTC',
      },
    },
    update_actions_status: {
      payloads: ({ payload }) => [
        payload,
        {
          to: 'dismissed',
          filter: {
            status: 'open',
            q: 'example',
            target_kind: 'page',
            approach: 'fix_technical',
            priority: 'high',
            family: 'link_graph',
            grouping: 'improve_pages',
            ownership: 'owned',
            topic: 'Trail',
          },
        },
      ],
      shown: { 'ids[]': `Action: ${PAGE}`, to: 'Decline 1 Action' },
    },
    analyze_page: {
      shown: {
        site_url_id: 'Page: https://example.test/crm-pricing',
        topic_id: 'Topic: CRM software',
        'prompt_ids[]': 'Prompt: best crm for small teams',
      },
    },
    reorder_opportunities: {
      shown: { 'ordered_opportunity_ids[]': '1: Second finding', expected_version: RACE_CHECK },
    },
    create_keyword_review: {
      payloads: async ({ scope }) => {
        const competitor = await fixtures.competitor(scope.projectId, {
          name: 'Rival Shoes',
          domains: ['rival.example'],
        });
        const quoted = await earlierRun(scope);
        const datasets: Json[] = [
          {
            kind: 'missing_keywords',
            competitor_id: competitor,
            depth: 40,
            order: 'difficulty',
            min_volume: 70,
            grouping: 'one_per_domain',
          },
          { kind: 'keyword_suggestions', seed: 'trail shoes', depth: 30 },
        ];
        const connection = await db
          .selectFrom('provider_connections')
          .select('id')
          .where('workspace_id', '=', scope.workspaceId)
          .where('transport_provider', '=', 'dataforseo')
          .executeTakeFirstOrThrow();
        return [
          {
            research_scope: 'exact_host',
            action: 'increase_depth',
            owned_target_id: await ownedSite(scope),
            previous_run_id: quoted,
            connection_id: connection.id,
            location_code: 2076,
            language_code: 'pt',
            reuse_recent: false,
            save_as_defaults: true,
            datasets,
          },
        ];
      },
      shown: {
        owned_target_id: 'Site: https://www.example.com',
        connection_id: 'Connection: DataForSEO',
        location_code: 'Market: Brazil · pt',
        reuse_recent: 'Reuse recent data: No',
        save_as_defaults: 'Saved as defaults: Yes',
        'datasets[].competitor_id': 'compared with Rival Shoes',
        'datasets[].grouping': 'one per domain',
        previous_run_id: 'Follows the run of: 2026-11-12 13:14 UTC',
      },
    },
    confirm_keyword_run: { shown: { run_id: 'for “trail shoes”' } },
    cancel_keyword_run: { shown: { run_id: 'Status: queued' } },
    save_keyword_preferences: {
      payloads: async ({ scope, payload }) => [
        {
          ...payload,
          owned_target_id: await ownedSite(scope),
          competitor_ids: [await fixtures.competitor(scope.projectId, { name: 'Rival Shoes' })],
          location_code: 2076,
          language_code: 'pt',
        },
      ],
      shown: {
        owned_target_id: 'Site, after: https://www.example.com',
        'competitor_ids[]': 'Competitors, after: Rival Shoes',
        location_code: 'Market, after: Brazil · pt',
        reuse_recent: 'Reuse recent data, after: No',
      },
    },
    derive_citation_matches: {
      shown: {
        backlink_dataset_id: 'Referring domains: example.com, 0 domains, saved 20',
        'audit_ids[]': 'UTC, queued',
      },
    },
    recompute_demand: {},
    override_query_classification: {
      shown: { query: 'Query: acme trail shoes' },
    },
    sync_performance: {},
    sync_integration: {
      payloads: ({ payload }) => [
        { ...payload, window_start: daysAgo(10), window_end: daysAgo(4) },
      ],
      shown: { connection_id: 'Property: https://www.example.com/' },
    },
    request_performance_range: {},
    discover_commerce_competitors: { shown: { 'targets[].id': 'product: Trail Runner' } },
    generate_buyer_prompts: {
      payloads: async ({ scope, payload }) => {
        const product = await db
          .selectFrom('commerce_products')
          .select('id')
          .where('project_id', '=', scope.projectId)
          .executeTakeFirstOrThrow();
        return [
          { ...payload, targets: [{ kind: 'product', id: product.id }], hero: true, count: 7 },
        ];
      },
      shown: {
        'targets[].kind': { internal: 'says which record the named target is' },
        'targets[].id': 'Targets: Trail Runner',
        count: 'Up to 7',
        hero: 'Hero products: Yes',
      },
    },
    add_buyer_prompt: { shown: { 'target.id': 'category: Footwear' } },
    edit_product: {
      payloads: ({ payload }) => [
        {
          ...payload,
          edit: {
            name: 'Trail Runner 2',
            brand: 'Acme Trail',
            description: 'Grips wet rock',
            price: 131.5,
            currency: 'EUR',
            canonical_url: 'https://acme.example/trail-2',
            image_url: 'https://acme.example/trail-2.png',
            sku: 'TR-2',
            gtin: '04006381333931',
            mpn: 'MPN-2',
            categories: ['Trail shoes'],
          },
        },
      ],
      shown: { product_id: 'Product: Trail Runner' },
    },
    set_product_lifecycle: { shown: { product_id: 'Product: Trail Runner' } },
    decide_competitor_candidate: {
      shown: { candidate_id: 'Rival Runner · Rival', decision: 'Approve a competitor' },
    },
    decide_buyer_prompt: {
      shown: { prompt_id: 'Which trail shoes grip wet rock?', approved: 'Approve a buyer prompt' },
    },
    update_brand_profile: {
      payloads: ({ payload }) => [
        {
          ...payload,
          positioning: 'Lasts longest',
          products_services: ['Trail Runner 2'],
          target_audience: 'Ultra runners',
          category: 'Trail shoes',
          buyer_type: 'b2c',
          market_scope: 'regional',
          business_model: 'd2c_product',
          service_areas: ['Alps'],
          buyer_roles: ['Coach'],
          category_terms: ['fell shoes'],
          jobs_to_be_done: ['Run on mud'],
        },
      ],
    },
    update_business_map: {
      payloads: async ({ scope }) => {
        const entry = (value: string) => ({ value, review_state: 'suggested', origin: 'model' });
        const offering = {
          attributes: [entry('Grippy')],
          situations: [entry('Wet rock')],
          audiences: [entry('Coaches')],
        };
        await db
          .updateTable('brand_profiles')
          .set({
            business_context: JSON.stringify({
              business_map: {
                offerings: [{ offering: 'Trail Runner', ...offering, exclusions: [] }],
              },
            }),
          })
          .where('project_id', '=', scope.projectId)
          .execute();
        const map = (review: string): Payload => ({
          offerings: [
            {
              offering: 'Trail Runner',
              attributes: [{ value: 'Grippy', review_state: review }],
              situations: [{ value: 'Wet rock', review_state: review }],
              audiences: [{ value: 'Coaches', review_state: review }],
              exclusions: [{ first: 'Grippy', second: 'Coaches' }],
            },
          ],
        });
        return [map('confirmed'), map('suggested')];
      },
      shown: {
        'offerings[].attributes[].review_state': 'attributes Grippy (suggested)',
        'offerings[].situations[].review_state': 'situations Wet rock (suggested)',
        'offerings[].audiences[].review_state': 'audiences Coaches (suggested)',
      },
    },
    create_brand_fact: {
      payloads: ({ payload }) => [{ ...payload, source_url: 'https://acme.example/pricing' }],
    },
    update_brand_fact: {
      payloads: ({ payload }) => [
        {
          ...payload,
          topic: 'plans',
          source_url: 'https://acme.example/pricing',
          status: 'retired',
        },
      ],
      shown: { fact_id: 'Fact: Acme Pro costs $49 per month.', expected_revision: RACE_CHECK },
    },
    override_claim_verdict: { shown: { verdict_id: 'Claim: Acme Pro costs $49 per month.' } },
    create_theme: {},
    rename_theme: { shown: { theme_id: 'Now: Comfort' } },
    merge_themes: { shown: { theme_id: 'Merge: Comfort', into_id: 'Into: Fit' } },
    delete_theme: { shown: { theme_id: 'Theme: Comfort' } },
    start_brand_discovery: {
      payloads: ({ payload }) => [
        { ...payload, language_code: 'pt', industry: 'Ecommerce', subindustry: 'Marketplaces' },
      ],
    },
    rerun_brand_discovery: { shown: { discovery_id: 'Brand: Acme' } },
    complete_brand_discovery: {
      payloads: ({ payload }) => [
        {
          ...payload,
          completion: {
            name: 'Acme project',
            domains: ['acme.com'],
            competitors: [{ name: 'Rival', aliases: ['Rvl'], domains: ['rival.example'] }],
            profile: {
              description: 'Makes trail shoes',
              positioning: 'Lasts longest',
              products_services: ['Trail Runner 2'],
              target_audience: 'Ultra runners',
              industry: 'Footwear',
              business_type: 'b2c',
              price_tier: 'premium',
              field_confidence: { category: 0.9 },
              category: 'Trail shoes',
              category_options: ['Road shoes'],
              category_aliases: ['Mud shoes'],
              category_terms: ['fell shoes'],
              jobs_to_be_done: ['Run on mud'],
              sector: 'Retail and Ecommerce',
              business_model: 'd2c_product',
              secondary_business_models: ['marketplace'],
              market_scope: 'regional',
              buyer_register: 'research_comparative',
              buyer_roles: ['Coach'],
              service_areas: ['Alps'],
              knowledge_strength: 'strong',
            },
          },
        },
      ],
      shown: {
        discovery_id: 'From the discovery of: https://acme.com',
        'completion.profile.field_confidence.*': UNSAVED,
      },
    },
    import_prompts: {
      async arrange() {
        const scope = await auditTenant(db, fixtures);
        const text = 'Which shoes grip mud?';
        return {
          scope,
          payload: {
            prompt_set_id: scope.setId,
            prompts: [{ text, ...PROMPT_DETAILS, topic: 'Road', enabled: false }],
          },
        };
      },
      shown: { prompt_set_id: 'Prompt set: Set', 'prompts[].enabled': 'not asked in audits' },
    },
    import_brand_facts: {
      async arrange() {
        const scope = await auditTenant(db, fixtures);
        const fact = {
          topic: 'pricing',
          statement: 'Acme Pro costs $59 per month.',
          source_url: 'https://acme.example/pricing',
        };
        return { scope, payload: { rows: [fact] } };
      },
    },
    import_catalog: {
      arrange: async () => ({
        scope: await auditTenant(db, fixtures),
        payload: {
          source: 'csv',
          filename: 'products.csv',
          content: 'title,brand,price\nTrail Runner,Acme,120\n',
        },
      }),
      shown: { content: 'New product: Trail Runner\nbrand: Acme\nprice: 120' },
    },
  };
}
