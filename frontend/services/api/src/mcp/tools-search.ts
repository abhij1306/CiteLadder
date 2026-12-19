import { z } from 'zod';
import { policy } from '../config.ts';
import { rankTrackingRead } from './evidence-rank.ts';
import {
  demandSnapshot,
  researchRuns,
  integrationStatus,
  searchDataset,
  searchIntelligence,
} from './evidence.ts';
import { optional, uuid, page, project, projectTool } from './tool-definitions.ts';

export const searchTools = {
  read_demand: projectTool({
    title: 'Read search demand',
    description:
      "Read the latest search-demand snapshot: the opportunities found in the project's own Search Console data, such as queries in striking distance of page one or rising and falling queries. The signals become Actions: use read_actions for the work.",
    notes: [
      'Pass the returned window to read_query_evidence for the query rows behind it.',
      'The change in signal count against the previous snapshot is not a cause.',
      'Keyword volumes from research live in read_search_intelligence.',
    ],
    schema: z.strictObject(project),
    read: demandSnapshot,
  }),
  read_integration_status: projectTool({
    title: 'Read connected data',
    description:
      'Read which data sources (Search Console, GA4, server logs) are connected and how far their import has got. Read it when another read returns unavailable or not_connected, before reading that again.',
    notes: [
      'Stages: not_connected, connected, importing, core_data_ready, analysis_ready or import_failed.',
      'Connecting a source happens in CiteLadder, not through this tool.',
    ],
    schema: z.strictObject(project),
    read: integrationStatus,
  }),
  read_search_intelligence: projectTool({
    title: 'Read keyword and backlink research',
    description:
      "List the keyword, competitor and backlink research datasets saved for this project; pass a dataset id to read_search_dataset for its rows. For the project's own Search Console queries use read_query_evidence instead.",
    notes: [
      'unavailable with no datasets means no research was run yet; this tool never starts research, which happens in CiteLadder.',
      'Some datasets hold provider aggregates rather than individual links.',
    ],
    schema: z.strictObject({
      ...project,
      view: z
        .enum(['datasets', 'runs'])
        .default('datasets')
        .describe(
          'datasets (the default); runs lists research runs with status, newest first, including runs awaiting confirmation, paged.',
        ),
      ...page,
    }),
    read: (read, args) =>
      args.view === 'runs' ? researchRuns(read, args) : searchIntelligence(read),
  }),
  read_rank_tracking: projectTool({
    title: 'Read rank tracking',
    description:
      "Read the project's tracked keywords and their Google checks: the site's best organic position and URL, competitors' positions and whether an AI Overview cited the brand. Pass keyword_id for one keyword's checks.",
    notes: [
      'A keyword never checked is not_run, a failed check is failed, and an observed check with position null means the site was not in the results checked; none of these is position zero.',
      'This tool never runs a check. keyword_id returns checks from the last year, newest first, at most 400.',
      'For keyword research estimates use read_search_intelligence.',
    ],
    schema: z.strictObject({
      ...project,
      keyword_id: optional(
        uuid.describe('A keyword id from this tool; omit for the paged keyword list.'),
      ),
      ...page,
    }),
    read: rankTrackingRead,
  }),
  read_search_dataset: projectTool({
    title: 'Read a research dataset',
    description:
      'Read the rows of one saved keyword or backlink research dataset, after read_search_intelligence has named it: keyword volumes, rankings, competitor keywords or referring domains. Columns depend on the dataset kind.',
    notes: [
      'Referring-domain and page totals are provider aggregates, not individual links: never report them as a link list.',
      'Rows are as saved at research time and are never refreshed by this read.',
      'Each row has a citeladder:// id for fetch; keep the same sort when paging.',
    ],
    schema: z.strictObject({
      ...project,
      dataset_id: uuid.describe(
        'A dataset id from read_search_intelligence; a dataset of another project is refused.',
      ),
      sort: optional(
        z
          .string()
          .describe(
            `The column to order by, which must exist for the dataset kind: one of ${[...policy.search_intelligence.row_sort_fields, ...policy.search_intelligence.auxiliary_sort_fields].join(', ')}. Omit to order by row id. Rows with no value sort last.`,
          ),
      ),
      direction: z
        .enum(['asc', 'desc'])
        .default('asc')
        .describe(
          'asc (the default) or desc; desc with a volume or rank column puts the largest first.',
        ),
      ...page,
    }),
    read: searchDataset,
  }),
};
