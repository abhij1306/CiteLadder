import {
  infiniteQueryOptions,
  mutationOptions,
  queryOptions,
  type QueryClient,
} from '@tanstack/react-query';
import type { z } from 'zod';

import { AGENT_CHAT_PAGE_SIZE } from '@/lib/config/agent';

import { apiClient, type ApiRequestOptions } from './client';
import { FIRST_CURSOR } from './query-client';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';
import {
  agentChatCreatedSchema,
  agentChatDetailSchema,
  agentChatSummarySchema,
  agentChatsPageSchema,
  agentInstructionsSchema,
  agentMessageSchema,
  agentOutputSchema,
  agentRevisionSchema,
  agentRevisionsPageSchema,
  agentRunSchema,
  agentPageFetchSchema,
  agentSkillCatalogSchema,
  agentSkillSchema,
  agentSuggestionResultSchema,
  agentSuggestionSchema,
  agentSuggestionsAppliedSchema,
  agentSuggestionsDismissedSchema,
  agentSuggestionsPageSchema,
  agentTurnAcceptedSchema,
  type AgentAttachment,
  type AgentChatCreateRequest,
  type AgentMessageRequest,
  type AgentProposalDecisionRequest,
  type AgentOutputEditRequest,
  type AgentOutputTargetRequest,
} from '@citeladder/contracts/agent';
import { strictValidate } from '@citeladder/contracts/validation';
import { definedQuery, withQuery } from './shared';
import { startLiveTurn } from '@/lib/agent/live-turns';
import { afterMutation, afterMutationError, afterSettled } from './mutation-callbacks';

export type AgentRun = z.infer<typeof agentRunSchema>;
export type AgentRevision = z.infer<typeof agentRevisionSchema>;
export type AgentOutput = z.infer<typeof agentOutputSchema>;
export type AgentDocumentRef = { chatId: string; outputId: string; number: number };
export type AgentMessage = z.infer<typeof agentMessageSchema>;
export type AgentWebSource = AgentMessage['web_sources'][number];
export type AgentChatSummary = z.infer<typeof agentChatSummarySchema>;
export type AgentChatDetail = z.infer<typeof agentChatDetailSchema>;
export type AgentSkill = z.infer<typeof agentSkillSchema>;
export type AgentCatalog = z.infer<typeof agentSkillCatalogSchema>;
export type AgentSuggestion = z.infer<typeof agentSuggestionSchema>;
export type AgentSuggestionsPage = z.infer<typeof agentSuggestionsPageSchema>;
export type AgentPageFetchDone = Extract<
  NonNullable<AgentChatDetail['page_fetch']>,
  { status: 'done' }
>;
export type SuggestionChange = 'apply' | 'dismiss' | 'revert';
type SuggestionRef = { chatId: string; outputId: string; suggestionId: string };
type ProposalRef = { chatId: string; messageId: string; index: number };
type ProposalDecision = 'confirm' | 'dismiss';
type ProposalChoice = ProposalRef & { decision: ProposalDecision; alwaysAllow?: boolean };
const outputPath = (document: { chatId: string; outputId: string }) =>
  `/agent/chats/${document.chatId}/outputs/${document.outputId}`;

const withKey = (idempotencyKey: string, options?: ApiRequestOptions): ApiRequestOptions => ({
  ...options,
  idempotencyKey,
  retryNetworkFailures: true,
});

async function admitTurn(
  { path, input, idempotencyKey }: { path: string; input: unknown; idempotencyKey: string },
  options?: ApiRequestOptions,
) {
  const accepted = strictValidate(
    agentTurnAcceptedSchema,
    await apiClient.post(path, input, withKey(idempotencyKey, options)),
    'agent.turn',
  );
  startLiveTurn(accepted.chat_id, accepted.run.id, options?.workspaceId ?? null);
  return accepted;
}

const agentApi = {
  skills: async (options?: ApiRequestOptions) =>
    strictValidate(
      agentSkillCatalogSchema,
      await apiClient.get('/agent/skills', options),
      'agent.skills',
    ),
  listChats: async (
    projectId: string,
    params: { q?: string; action_id?: string; cursor?: string; limit?: number },
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      agentChatsPageSchema,
      await apiClient.get(
        withQuery(`/projects/${projectId}/agent/chats`, definedQuery(params)),
        options,
      ),
      'agent.listChats',
    ),
  createChat: async (
    {
      projectId,
      input,
      idempotencyKey,
    }: { projectId: string; input: AgentChatCreateRequest; idempotencyKey: string },
    options?: ApiRequestOptions,
  ) => {
    const accepted = strictValidate(
      agentChatCreatedSchema,
      await apiClient.post(
        `/projects/${projectId}/agent/chats`,
        input,
        withKey(idempotencyKey, options),
      ),
      'agent.createChat',
    );
    if (accepted.run)
      startLiveTurn(accepted.chat_id, accepted.run.id, options?.workspaceId ?? null);
    return accepted;
  },
  getChat: async (chatId: string, options?: ApiRequestOptions) =>
    strictValidate(
      agentChatDetailSchema,
      await apiClient.get(`/agent/chats/${chatId}`, options),
      'agent.getChat',
    ),
  sendMessage: async (
    {
      chatId,
      input,
      idempotencyKey,
    }: { chatId: string; input: AgentMessageRequest; idempotencyKey: string },
    options?: ApiRequestOptions,
  ) => admitTurn({ path: `/agent/chats/${chatId}/messages`, input, idempotencyKey }, options),
  runPageFetch: async (chatId: string, options?: ApiRequestOptions) =>
    strictValidate(
      agentPageFetchSchema,
      await apiClient.post(`/agent/chats/${chatId}/page-fetch/run`, {}, options),
      'agent.runPageFetch',
    ),
  cancelRun: async (chatId: string, runId: string, options?: ApiRequestOptions) =>
    strictValidate(
      agentRunSchema,
      await apiClient.post(`/agent/chats/${chatId}/runs/${runId}/cancel`, {}, options),
      'agent.cancelRun',
    ),
  revisions: async (chatId: string, outputId: string, options?: ApiRequestOptions) =>
    strictValidate(
      agentRevisionsPageSchema,
      await apiClient.get(`/agent/chats/${chatId}/outputs/${outputId}/revisions`, options),
      'agent.revisions',
    ),
  editOutput: async (
    document: { chatId: string; outputId: string },
    input: AgentOutputEditRequest,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      agentRevisionSchema,
      await apiClient.post(
        `/agent/chats/${document.chatId}/outputs/${document.outputId}/revisions`,
        input,
        options,
      ),
      'agent.editOutput',
    ),
  restoreRevision: async (
    document: { chatId: string; outputId: string },
    revisionId: string,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      agentRevisionSchema,
      await apiClient.post(
        `/agent/chats/${document.chatId}/outputs/${document.outputId}/revisions/${revisionId}/restore`,
        {},
        options,
      ),
      'agent.restoreRevision',
    ),
  suggestions: async (
    document: { chatId: string; outputId: string },
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      agentSuggestionsPageSchema,
      await apiClient.get(`${outputPath(document)}/suggestions`, options),
      'agent.suggestions',
    ),
  changeSuggestion: async (
    {
      target,
      change,
      baseRevisionId,
    }: { target: SuggestionRef; change: SuggestionChange; baseRevisionId: string },
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      agentSuggestionResultSchema,
      await apiClient.post(
        `${outputPath(target)}/suggestions/${target.suggestionId}/${change}`,
        { base_revision_id: baseRevisionId },
        options,
      ),
      'agent.changeSuggestion',
    ),
  applyAllSuggestions: async (
    document: { chatId: string; outputId: string },
    baseRevisionId: string,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      agentSuggestionsAppliedSchema,
      await apiClient.post(
        `${outputPath(document)}/suggestions/apply-all`,
        { base_revision_id: baseRevisionId },
        options,
      ),
      'agent.applyAllSuggestions',
    ),
  dismissAllSuggestions: async (
    document: { chatId: string; outputId: string },
    baseRevisionId: string,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      agentSuggestionsDismissedSchema,
      await apiClient.post(
        `${outputPath(document)}/suggestions/dismiss-all`,
        { base_revision_id: baseRevisionId },
        options,
      ),
      'agent.dismissAllSuggestions',
    ),
  chooseOutputTarget: async (
    document: { chatId: string; outputId: string },
    input: AgentOutputTargetRequest,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      agentChatDetailSchema,
      await apiClient.post(`${outputPath(document)}/target`, input, options),
      'agent.chooseOutputTarget',
    ),
  decideProposal: async (ref: ProposalChoice, options?: ApiRequestOptions) => {
    const body: AgentProposalDecisionRequest = { always_allow: ref.alwaysAllow ?? false };
    const detail = strictValidate(
      agentChatDetailSchema,
      await apiClient.post(
        `/agent/chats/${ref.chatId}/messages/${ref.messageId}/proposals/${ref.index}/${ref.decision}`,
        body,
        options,
      ),
      'agent.decideProposal',
    );
    const run = detail.latest_run;
    if (ref.decision === 'confirm' && run?.status === 'queued')
      startLiveTurn(detail.chat.id, run.id, options?.workspaceId ?? null);
    return detail;
  },
  instructions: async (projectId: string, options?: ApiRequestOptions) =>
    strictValidate(
      agentInstructionsSchema,
      await apiClient.get(`/projects/${projectId}/agent/instructions`, options),
      'agent.instructions',
    ),
  saveInstructions: async (projectId: string, text: string, options?: ApiRequestOptions) =>
    strictValidate(
      agentInstructionsSchema,
      await apiClient.put(`/projects/${projectId}/agent/instructions`, { text }, options),
      'agent.saveInstructions',
    ),
};

export const agentQueries = {
  skills: (workspaceId: string | null) =>
    queryOptions({
      queryKey: queryKeys.agent.skills(workspaceId),
      queryFn: ({ signal }) => agentApi.skills({ signal, workspaceId }),
      staleTime: Infinity,
    }),
  chats: (scope: ProjectScope, filters: { q?: string; actionId?: string }) =>
    infiniteQueryOptions({
      queryKey: queryKeys.agent.chats(scope, {
        q: filters.q || null,
        actionId: filters.actionId ?? null,
      }),
      initialPageParam: FIRST_CURSOR,
      queryFn: ({ signal, pageParam }) =>
        agentApi.listChats(
          scope.projectId,
          {
            q: filters.q || undefined,
            action_id: filters.actionId,
            cursor: pageParam,
            limit: AGENT_CHAT_PAGE_SIZE,
          },
          { signal, workspaceId: scope.workspaceId },
        ),
      getNextPageParam: (page) => page.next_cursor ?? undefined,
    }),
  chat: (workspaceId: string | null, chatId: string) =>
    queryOptions({
      queryKey: queryKeys.agent.chat(workspaceId, chatId),
      queryFn: ({ signal }) => agentApi.getChat(chatId, { signal, workspaceId }),
    }),
  revisions: (revision: {
    workspaceId: string | null;
    chatId: string;
    outputId: string;
    latestRevisionId: string;
  }) =>
    queryOptions({
      queryKey: queryKeys.agent.revisions(revision),
      queryFn: ({ signal }) =>
        agentApi.revisions(revision.chatId, revision.outputId, {
          signal,
          workspaceId: revision.workspaceId,
        }),
    }),
  suggestions: (
    workspaceId: string | null,
    document: { chatId: string; outputId: string },
    marker: { revisionId: string; messageId: string | null },
  ) =>
    queryOptions({
      queryKey: queryKeys.agent.suggestions({
        workspaceId,
        chatId: document.chatId,
        outputId: document.outputId,
        marker,
      }),
      queryFn: ({ signal }) => agentApi.suggestions(document, { signal, workspaceId }),
    }),
  instructions: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.agent.instructions(scope),
      queryFn: ({ signal }) =>
        agentApi.instructions(scope.projectId, { signal, workspaceId: scope.workspaceId }),
    }),
};

export const refreshAgentChat = (client: QueryClient, chatId: string) =>
  client.invalidateQueries({ queryKey: queryKeys.agent.chatDetail(chatId) });

const refreshAgentOutput = (client: QueryClient, chatId: string) =>
  Promise.all([
    refreshAgentChat(client, chatId),
    client.invalidateQueries({ queryKey: queryKeys.agent.chatRevisions(chatId) }),
  ]);

const refreshPageDocument = (client: QueryClient, chatId: string) =>
  Promise.all([
    refreshAgentOutput(client, chatId),
    client.invalidateQueries({ queryKey: queryKeys.agent.chatSuggestions(chatId) }),
  ]);

const refreshAgentChatLists = (client: QueryClient, projectId: string) =>
  client.invalidateQueries({ queryKey: queryKeys.agent.chatLists(projectId) });

const RECORD_KEYED: ReadonlySet<string> = new Set([
  'actions',
  'runs',
  'site-health',
  'integrations',
  'brand-discovery',
  'billing',
]);

export const agentMutations = {
  createChat: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (vars: {
        projectId: string;
        input: AgentChatCreateRequest;
        idempotencyKey: string;
      }) => agentApi.createChat(vars, { workspaceId }),
      onSuccess: afterMutation(async ({ client, data: accepted, variables: vars }) => {
        void refreshAgentChatLists(client, vars.projectId);
        if (vars.input.action_id)
          void client.invalidateQueries({ queryKey: queryKeys.actions.all });
        await client.prefetchQuery(agentQueries.chat(workspaceId, accepted.chat_id));
      }),
    }),
  sendMessage: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (vars: {
        chatId: string;
        message: string;
        skillId?: string | null;
        mentions?: string[];
        attachments?: AgentAttachment[];
        model?: string;
        reasoning_effort?: AgentMessageRequest['reasoning_effort'];
        connectorsOff?: string[];
        idempotencyKey: string;
      }) =>
        agentApi.sendMessage(
          {
            chatId: vars.chatId,
            input: {
              message: vars.message,
              skill_id: vars.skillId,
              mentions: vars.mentions,
              attachments: vars.attachments,
              model: vars.model,
              reasoning_effort: vars.reasoning_effort,
              connectors_off: vars.connectorsOff,
            },
            idempotencyKey: vars.idempotencyKey,
          },
          { workspaceId: scope.workspaceId },
        ),
      onSuccess: afterMutation(({ client, data: accepted, variables: vars }) => {
        client.setQueryData<AgentChatDetail>(
          queryKeys.agent.chat(scope.workspaceId, vars.chatId),
          (current) => (current ? { ...current, latest_run: accepted.run } : current),
        );
        void Promise.all([
          refreshAgentChat(client, vars.chatId),
          refreshAgentChatLists(client, scope.projectId),
        ]);
      }),
    }),
  runPageFetch: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (vars: { chatId: string }) => agentApi.runPageFetch(vars.chatId, { workspaceId }),
      onSettled: afterSettled(({ client, variables: vars }) =>
        refreshAgentChat(client, vars.chatId),
      ),
    }),
  cancelRun: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (vars: { chatId: string; runId: string }) =>
        agentApi.cancelRun(vars.chatId, vars.runId, { workspaceId }),
      onSuccess: afterMutation(
        ({ client, variables: vars }) => void refreshAgentChat(client, vars.chatId),
      ),
    }),
  editOutput: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (vars: {
        chatId: string;
        outputId: string;
        baseRevisionId: string;
        title: string;
        body: string;
      }) =>
        agentApi.editOutput(
          vars,
          { base_revision_id: vars.baseRevisionId, title: vars.title, body: vars.body },
          { workspaceId },
        ),
      onSuccess: afterMutation(({ client, variables: vars }) =>
        refreshAgentOutput(client, vars.chatId),
      ),
    }),
  restoreRevision: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (vars: { chatId: string; outputId: string; revisionId: string }) =>
        agentApi.restoreRevision(vars, vars.revisionId, { workspaceId }),
      onSuccess: afterMutation(({ client, variables: vars }) =>
        refreshAgentOutput(client, vars.chatId),
      ),
    }),
  chooseOutputTarget: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (vars: { chatId: string; outputId: string; decision: 'link' | 'keep' }) =>
        agentApi.chooseOutputTarget(vars, { decision: vars.decision }, { workspaceId }),
      onSuccess: afterMutation(({ client, data: detail, variables: vars }) => {
        client.setQueryData(queryKeys.agent.chat(workspaceId, vars.chatId), detail);
      }),
      onError: afterMutationError(
        ({ client, variables: vars }) => void refreshAgentChat(client, vars.chatId),
      ),
      onSettled: afterSettled(({ client }) =>
        client.invalidateQueries({ queryKey: queryKeys.actions.all }),
      ),
    }),
  decideProposal: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (vars: ProposalChoice) => agentApi.decideProposal(vars, { workspaceId }),
      onSuccess: afterMutation(({ client, data: detail, variables: vars }) => {
        client.setQueryData(queryKeys.agent.chat(workspaceId, vars.chatId), detail);
        const projectId = detail.chat.project_id;
        if (vars.decision === 'confirm')
          void client.invalidateQueries({
            predicate: ({ queryKey }) =>
              queryKey.includes(projectId) || RECORD_KEYED.has(String(queryKey[0])),
          });
      }),
      onError: afterMutationError(
        ({ client, variables: vars }) => void refreshAgentChat(client, vars.chatId),
      ),
    }),
  changeSuggestion: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (vars: SuggestionRef & { change: SuggestionChange; baseRevisionId: string }) =>
        agentApi.changeSuggestion(
          { target: vars, change: vars.change, baseRevisionId: vars.baseRevisionId },
          { workspaceId },
        ),
      onSettled: afterSettled(({ client, variables: vars }) =>
        refreshPageDocument(client, vars.chatId),
      ),
    }),
  applyAllSuggestions: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (vars: { chatId: string; outputId: string; baseRevisionId: string }) =>
        agentApi.applyAllSuggestions(vars, vars.baseRevisionId, { workspaceId }),
      onSettled: afterSettled(({ client, variables: vars }) =>
        refreshPageDocument(client, vars.chatId),
      ),
    }),
  dismissAllSuggestions: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (vars: { chatId: string; outputId: string; baseRevisionId: string }) =>
        agentApi.dismissAllSuggestions(vars, vars.baseRevisionId, { workspaceId }),
      onSettled: afterSettled(({ client, variables: vars }) =>
        refreshPageDocument(client, vars.chatId),
      ),
    }),
  saveInstructions: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (text: string) =>
        agentApi.saveInstructions(scope.projectId, text, { workspaceId: scope.workspaceId }),
      onSuccess: afterMutation(({ client, data: saved }) => {
        client.setQueryData(queryKeys.agent.instructions(scope), saved);
      }),
    }),
};
