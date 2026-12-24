import { z } from 'zod';
import { ACTION_STATUS_ANY, actionStatusSchema } from '@citeladder/contracts/action-status';
import { actionTreeGroupBySchema } from '@citeladder/contracts/actions';
import { policy } from '../config.ts';
import {
  actionsRead,
  differentiationRead,
  promptPortfolio,
  seedQueriesRead,
  shelfRead,
} from './evidence.ts';
import { competitorsRead } from './evidence-competitors.ts';
import { promptMetricsRead, queryFanoutsRead } from './evidence-prompts.ts';
import { promptCandidates, promptSets } from './evidence-prompt-setup.ts';
import { commerceSetup } from './evidence-commerce.ts';
import { actionGroups, pageActions } from './views-work.ts';
import { McpInputError } from './types.ts';
import {
  optional,
  uuid,
  page,
  run,
  latestRun,
  project,
  engine,
  cohort,
  market_id,
  topic_id,
  prompt_id,
  projectTool,
  SENTIMENT_MINIMUM,
} from './tool-definitions.ts';

export const promptTools = {
  read_prompt_portfolio: projectTool({
    title: 'Read prompts',
    description:
      'List the prompts the project tracks, with topic, cohort and status, so you know what is measured before reading results. To find a prompt by its wording use search; for what engines answered use read_visibility_results with its prompt_id. Prompt ids feed the update_prompt_text, update_prompts and launch_audit change kinds.',
    notes: [
      'Core prompts are scored; comparison prompts name a competitor and are reported separately.',
      'The first page also has topics: every project topic, including topics with no prompts yet; topics_truncated says the list is partial.',
    ],
    schema: z.strictObject({
      ...project,
      prompt_set_id: optional(
        uuid.describe(
          'A prompt set id from an earlier row of this tool; omit for every set in the project.',
        ),
      ),
      view: z
        .enum(['prompts', 'sets', 'candidates'])
        .default('prompts')
        .describe(
          'prompts (the default); sets lists every prompt set, empty ones included; candidates lists suggested prompts waiting for review. Each is paged.',
        ),
      cohort: optional(
        z
          .enum(['core', 'comparison'])
          .describe(
            'Keep only scored or only comparison prompts; combines with the other filters.',
          ),
      ),
      intent: optional(
        z
          .enum(policy.prompts.intents)
          .describe('Keep only prompts with this intent; evaluation marks brand prompts.'),
      ),
      active_only: z
        .boolean()
        .default(false)
        .describe(
          'true keeps only prompts audits measure now; false (the default) also lists disabled and archived ones.',
        ),
      ...page,
    }),
    read: (read, args) => {
      switch (args.view) {
        case 'sets':
          return promptSets(read, args);
        case 'candidates':
          return promptCandidates(read, args);
        case 'prompts':
          return promptPortfolio(read, args);
        default:
          return args.view satisfies never;
      }
    },
  }),
  read_prompt_metrics: projectTool({
    title: 'Read prompt metrics',
    description:
      "Find which prompts the brand wins or loses: one run's prompts ranked by score, or one prompt's score and answers across runs. Use read_prompt_portfolio for every prompt's wording and read_visibility_results for every answer of one run.",
    notes: [
      'Null rates, win rate or sentiment are unavailable or not applicable, never zero.',
      SENTIMENT_MINIMUM,
    ],
    schema: z.strictObject({
      ...project,
      market_id,
      view: z
        .enum(['list', 'history', 'answers'])
        .default('list')
        .describe(
          "list ranks one run's prompts by score, with their change against the previous run (the default); history is one prompt's score per run with the Actions implemented along the way; answers lists that prompt's answers across runs, newest first. history and answers need prompt_id.",
        ),
      prompt_id,
      audit_id: optional(run.describe('With view list: a run id (audit_id); omit for the latest.')),
      baseline_id: optional(
        uuid.describe('With view list: an earlier run id to measure change against.'),
      ),
      engine,
      cohort,
      ...page,
    }),
    read: promptMetricsRead,
  }),
  read_query_fanouts: projectTool({
    title: 'Read query fanouts',
    description:
      "Read the web and X searches engines ran while answering one run's prompts: each query with how often it ran, its share, its change against the previous comparable run and the prompts behind it. Use read_prompt_metrics for the prompts themselves.",
    notes: [
      'event_count, distinct_queries and coverage describe the whole run, unaffected by paging.',
      'A null change means the run was not compared; null named brands means the run counted no queries.',
    ],
    schema: z.strictObject({
      ...project,
      market_id,
      audit_id: latestRun,
      engine,
      cohort,
      topic_id,
      prompt_id,
      search: optional(z.string().trim().min(1).max(512).describe('Words a query must contain.')),
      order: z
        .enum(['top', 'rising', 'falling'])
        .default('top')
        .describe('top by share (the default); rising or falling by change since the last run.'),
      ...page,
    }),
    read: queryFanoutsRead,
  }),
  read_competitors: projectTool({
    title: 'Read competitors',
    description:
      "Read the competitors: the tracked roster, one tracked competitor against the brand over a run, or pending suggestions from audits. Use read_visibility_overview for every brand's rates side by side. A user accepts a suggestion with the review_competitor_suggestion change kind or in CiteLadder.",
    notes: ['A suggestion is a signal, not a tracked competitor, until the user accepts it.'],
    schema: z.strictObject({
      ...project,
      view: z
        .enum(['list', 'focus', 'suggestions'])
        .default('list')
        .describe(
          'list is the tracked roster and the brand domains (the default); focus is one tracked competitor against the brand over a run and needs name; suggestions lists pending competitor suggestions from audits.',
        ),
      name: optional(
        z
          .string()
          .trim()
          .min(1)
          .max(255)
          .describe('With view focus: a tracked competitor exactly as view list names it.'),
      ),
      market_id,
      audit_id: optional(
        run.describe('With view focus: a run id (audit_id); omit for the latest.'),
      ),
      engine,
      cohort,
      topic_id,
    }),
    read: competitorsRead,
  }),
  read_seed_queries: projectTool({
    title: 'Read seed queries',
    description:
      "List the question-like, non-branded searches from the project's search data that CiteLadder words new prompts from: each query's id, text and topic. For query clicks and impressions use read_performance. Pass the source as seed_source and the kept query ids as seed_query_ids to generate_prompts.",
    notes: [
      'A seed steers wording and is never copied into a prompt.',
      'There is no volume or impression count: a query here is not AI prompt volume.',
    ],
    schema: z.strictObject(project),
    read: seedQueriesRead,
  }),
  read_actions: projectTool({
    title: 'Read Actions',
    description:
      'List the work CiteLadder recommends to improve visibility, highest priority first: open and in-progress Actions by default. For the search demand behind them use read_demand. Pass action_id for one Action in full, or group_by for the grouped tree. The update_action_status change kind accepts, declines or restores one. The declare_implemented change kind records that its work is done.',
    notes: [
      'Statuses: open (New), in_progress (accepted), done (declared implemented; its measurement is measuring or verified) and dismissed (Declined).',
      'status_counts counts every status, whatever the filter.',
    ],
    schema: z.strictObject({
      ...project,
      action_id: optional(
        uuid.describe('An Action id from a previous list, to read that one Action in full.'),
      ),
      status: optional(
        z
          .enum([...actionStatusSchema.options, ACTION_STATUS_ANY])
          .describe(
            'Keep only Actions with this status; any keeps every status. Omitted: open and in progress only.',
          ),
      ),
      query: optional(
        z
          .string()
          .trim()
          .min(1)
          .max(policy.opportunity.actions.ACTION_SEARCH_MAX_CHARS)
          .describe(
            'Keep only Actions whose title contains this text (case-insensitive). Combine with status any to search every status.',
          ),
      ),
      site_url_id: optional(uuid.describe('A page id (site_url_id) from read_site_pages.')),
      group_by: optional(actionTreeGroupBySchema.describe('Group the Actions this way.')),
      ...page,
    }),
    read: (read, args) => {
      if (args.action_id) return actionsRead(read, args);
      if (args.site_url_id && args.group_by)
        throw new McpInputError('Pass site_url_id or group_by, not both');
      if (args.site_url_id) return pageActions(read, { ...args, site_url_id: args.site_url_id });
      if (args.group_by) return actionGroups(read, { ...args, group_by: args.group_by });
      return actionsRead(read, args);
    },
  }),
  read_content_differentiation: projectTool({
    title: 'Read content comparisons',
    description:
      'Read how the competitor pages AI answers cite differ from your own page on the topics they win; use it before rewriting a page to compete. Returns up to the 10 newest comparison reports. Use read_visibility_sources to find the competing pages.',
    notes: [
      'A report with state insufficient_evidence had fewer than 3 readable competitor pages or no matching owned page.',
      'An empty list means no comparison was made yet; this tool never reads new pages.',
    ],
    schema: z.strictObject(project),
    read: differentiationRead,
  }),
  read_ai_shelf: projectTool({
    title: 'Read the AI Shelf',
    description:
      "Read how AI answers recommend an ecommerce project's products over a window of days: visibility, win rate, position, prices and merchants. In view products, holder_id reads one product's page. For brand mentions use read_visibility_overview.",
    notes: [
      'kind is owned, approved_competitor or ai_observed_competitor.',
      'Visibility is the share of the answers in scope that named the product; win rate is the share of its ordered appearances at rank 1.',
      'A null metric is unavailable (no answer in scope, or no ordered appearance), never zero.',
    ],
    schema: z.strictObject({
      ...project,
      view: z
        .enum([
          'products',
          'overview',
          'catalog',
          'competitor_candidates',
          'buyer_prompts',
          'discoveries',
        ])
        .default('products')
        .describe(
          'products is visibility per product (the default; source all adds competitors); overview is the shopping totals: shelf slots, share of shelf per brand, merchants and fan-out; catalog lists your products; competitor_candidates, buyer_prompts and discoveries (competitor searches still running) list the commerce setup. Each list is paged.',
        ),
      holder_id: optional(
        uuid.describe('A holder_id from a previous product list, to read that product in full.'),
      ),
      source: optional(
        z
          .enum(['catalog', 'all'])
          .describe(
            'catalog (the default) lists your products; all adds approved and AI-observed competitors.',
          ),
      ),
      category_id: optional(
        uuid.describe('A category id from this tool, to list only its products.'),
      ),
      window_days: optional(
        z
          .number()
          .int()
          .describe(
            `Days of answers to read, one of ${policy.commerce.products.window_days.join(', ')}; omit for ${policy.commerce.products.default_window_days}.`,
          ),
      ),
      ...page,
    }),
    read: (read, args) =>
      args.view === 'products' || args.view === 'overview'
        ? shelfRead(read, { ...args, view: args.view })
        : commerceSetup(read, { ...args, view: args.view }),
  }),
};
