import { useMutation, useQuery } from '@tanstack/react-query';
import {
  metaSuggestionField,
  type MetaSuggestionRequestResponse,
  type MetaSuggestionRule,
} from '@citeladder/contracts/site-health';
import type { MetaSuggestionGenerateRequest } from '@citeladder/contracts/site-health-requests';

import { useToast } from '@/components/ui/toast';
import { mutationNoticeForError } from '@/lib/api/mutation-notice';
import { siteHealthMutations, siteHealthQueries } from '@/lib/api/site-health-queries';
import { formatCount, pluralCount } from '@/lib/format';
import { META_SUGGESTION_POLL_MS } from '@/lib/config/site-health';
import { useWorkspaceCapability } from '@/lib/project/project-context';

function queuedMessage(result: MetaSuggestionRequestResponse) {
  if (result.queued_count === 0) return 'Every page already has a suggestion';
  const queued = `Generating ${pluralCount(result.queued_count, 'suggestion')}`;
  return result.remaining_count > 0
    ? `${queued}; ${formatCount(result.remaining_count)} more after this batch`
    : queued;
}

export function useMetaSuggestions({
  workspaceId,
  crawlId,
  groupId,
  rule,
  siteUrlIds,
}: Readonly<{
  workspaceId: string | null;
  crawlId: string;
  groupId: string;
  rule: MetaSuggestionRule;
  siteUrlIds: readonly string[];
}>) {
  const mutation = useMutation(
    siteHealthMutations.requestMetaSuggestions(workspaceId, crawlId, groupId),
  );
  const options = siteHealthQueries.metaSuggestions(workspaceId, crawlId, { groupId, siteUrlIds });
  const read = useQuery({
    ...options,
    refetchInterval: mutation.isPending ? META_SUGGESTION_POLL_MS : options.refetchInterval,
  });
  const toast = useToast();
  const allowed = useWorkspaceCapability('run');
  const asked =
    mutation.isPending && read.dataUpdatedAt <= mutation.submittedAt
      ? mutation.variables
      : undefined;
  const items = new Map((read.data?.items ?? []).map((item) => [item.site_url_id, item]));
  return {
    field: metaSuggestionField(rule),
    read,
    allowed,
    requesting: mutation.isPending,
    item: (siteUrlId: string) => items.get(siteUrlId),
    suggestion: (siteUrlId: string) =>
      read.isSuccess ? (items.get(siteUrlId)?.suggestion ?? null) : undefined,
    generating: (siteUrlId: string) =>
      asked !== undefined && (asked.kind === 'all' || asked.site_url_ids.includes(siteUrlId)),
    request: (body: MetaSuggestionGenerateRequest) =>
      mutation.mutate(body, {
        onSuccess: (result) => toast.notify(queuedMessage(result)),
        onError: (error) =>
          toast.notify(
            "Couldn't start generating",
            mutationNoticeForError(error, { action: 'generate suggestions' }).message,
            { tone: 'negative' },
          ),
      }),
  };
}

export type MetaSuggestionsState = ReturnType<typeof useMetaSuggestions>;
