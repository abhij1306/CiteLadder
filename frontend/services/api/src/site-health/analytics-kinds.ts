import type { AnalyticsKinds } from '../queue/executor.ts';
import { policy } from '../config.ts';
import { compensateInternalLinks, internalLinkJudge } from './internal-link-judgments.ts';
import { publishInternalLinks } from './internal-link-publish.ts';
import { prepareInternalLinks } from './internal-link-prepare.ts';
import { failLinkRun } from './internal-link-runs.ts';
import { compensateMetaSuggestions, metaSuggestionTask } from './meta-suggestion-task.ts';

export const internalLinkKinds = {
  internal_link_prepare: {
    run: prepareInternalLinks,
    compensate: failLinkRun('preparation_failed'),
  },
  internal_link_judgment: { run: internalLinkJudge(), compensate: compensateInternalLinks },
  internal_link_publish: {
    run: publishInternalLinks,
    compensate: failLinkRun('publication_failed'),
  },
  meta_suggestions: {
    run: metaSuggestionTask(),
    compensate: compensateMetaSuggestions,
    leaseTtlSeconds: policy.meta_suggestions.lease_ttl_seconds,
  },
} as const satisfies AnalyticsKinds;
