import {
  infiniteQueryOptions,
  mutationOptions,
  queryOptions,
  type QueryClient,
} from '@tanstack/react-query';
import type { z } from 'zod';

import { AGENT_CHAT_PAGE_SIZE } from '@/lib/config/agent';

import { type ApiRequestOptions } from './client';
import { expecting } from './request';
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
  const accepted = await expecting(agentTurnAcceptedSchema, 'agent.turn').post(
    path,
    input,
    withKey(idempotencyKey, options),
  );
  startLiveTurn(accepted.chat_id, accepted.run.id, options?.workspaceId ?? null);
  return accepted;
}

const agentApi = {
  skills: async (options?: ApiRequestOptions) =>
    expecting(agentSkillCatalogSchema, 'agent.skills').get('/agent/skills', options),
  listChats: async (
    projectId: string,
    params: { q?: string; action_id?: string; cursor?: string; limit?: number },
    options?: ApiRequestOptions,
  ) =>
    expecting(agentChatsPageSchema, 'agent.listChats').get(
      withQuery(`/projects/${projectId}/agent/chats`, definedQuery(params)),
      options,
    ),
  createChat: async (
    {
      projectId,
      input,
      idempotencyKey,
    }: { projectId: string; input: AgentChatCreateRequest; idempotencyKey: string },
    options?: ApiRequestOptions,
  ) => {
    const accepted = await expecting(agentChatCreatedSchema, 'agent.createChat').post(
      `/projects/${projectId}/agent/chats`,
      input,
      withKey(idempotencyKey, options),
    );
    if (accepted.run)
      startLiveTurn(accepted.chat_id, accepted.run.id, options?.workspaceId ?? null);
    return accepted;
  },
  getChat: async (chatId: string, options?: ApiRequestOptions) =>
    expecting(agentChatDetailSchema, 'agent.getChat').get(`/agent/chats/${chatId}`, options),
  sendMessage: async (
    {
      chatId,
      input,
      idempotencyKey,
    }: { chatId: string; input: AgentMessageRequest; idempotencyKey: string },
    options?: ApiRequestOptions,
  ) => admitTurn({ path: `/agent/chats/${chatId}/messages`, input, idempotencyKey }, options),
  runPageFetch: async (chatId: string, options?: ApiRequestOptions) =>
    expecting(agentPageFetchSchema, 'agent.runPageFetch').post(
      `/agent/chats/${chatId}/page-fetch/run`,
      {},
      options,
    ),
  cancelRun: async (chatId: string, runId: string, options?: ApiRequestOptions) =>
    expecting(agentRunSchema, 'agent.cancelRun').post(
      `/agent/chats/${chatId}/runs/${runId}/cancel`,
      {},
      options,
    ),
  revisions: async (chatId: string, outputId: string, options?: ApiRequestOptions) =>
    expecting(agentRevisionsPageSchema, 'agent.revisions').get(
      `/agent/chats/${chatId}/outputs/${outputId}/revisions`,
      options,
    ),
  editOutput: async (
    document: { chatId: string; outputId: string },
    input: AgentOutputEditRequest,
    options?: ApiRequestOptions,
  ) =>
    expecting(agentRevisionSchema, 'agent.editOutput').post(
      `/agent/chats/${document.chatId}/outputs/${document.outputId}/revisions`,
      input,
      options,
    ),
  restoreRevision: async (
    document: { chatId: string; outputId: string },
    revisionId: string,
    options?: ApiRequestOptions,
  ) =>
    expecting(agentRevisionSchema, 'agent.restoreRevision').post(
      `/agent/chats/${document.chatId}/outputs/${document.outputId}/revisions/${revisionId}/restore`,
      {},
      options,
    ),
  suggestions: async (
    document: { chatId: string; outputId: string },
    options?: ApiRequestOptions,
  ) =>
    expecting(agentSuggestionsPageSchema, 'agent.suggestions').get(
      `${outputPath(document)}/suggestions`,
      options,
    ),
  changeSuggestion: async (
    {
      target,
      change,
      baseRevisionId,
    }: { target: SuggestionRef; change: SuggestionChange; baseRevisionId: string },
    options?: ApiRequestOptions,
  ) =>
    expecting(agentSuggestionResultSchema, 'agent.changeSuggestion').post(
      `${outputPath(target)}/suggestions/${target.suggestionId}/${change}`,
      { base_revision_id: baseRevisionId },
      options,
    ),
  applyAllSuggestions: async (
    document: { chatId: string; outputId: string },
    baseRevisionId: string,
    options?: ApiRequestOptions,
  ) =>
    expecting(agentSuggestionsAppliedSchema, 'agent.applyAllSuggestions').post(
      `${outputPath(document)}/suggestions/apply-all`,
      { base_revision_id: baseRevisionId },
      options,
    ),
  dismissAllSuggestions: async (
    document: { chatId: string; outputId: string },
    baseRevisionId: string,
    options?: ApiRequestOptions,
  ) =>
    expecting(agentSuggestionsDismissedSchema, 'agent.dismissAllSuggestions').post(
      `${outputPath(document)}/suggestions/dismiss-all`,
      { base_revision_id: baseRevisionId },
      options,
    ),
  chooseOutputTarget: async (
    document: { chatId: string; outputId: string },
    input: AgentOutputTargetRequest,
    options?: ApiRequestOptions,
  ) =>
    expecting(agentChatDetailSchema, 'agent.chooseOutputTarget').post(
      `${outputPath(document)}/target`,
      input,
      options,
    ),
  decideProposal: async (ref: ProposalChoice, options?: ApiRequestOptions) => {
    const body: AgentProposalDecisionRequest = { always_allow: ref.alwaysAllow ?? false };
    const detail = await expecting(agentChatDetailSchema, 'agent.decideProposal').post(
      `/agent/chats/${ref.chatId}/messages/${ref.messageId}/proposals/${ref.index}/${ref.decision}`,
      body,
      options,
    );
    const run = detail.latest_run;
    if (ref.decision === 'confirm' && run?.status === 'queued')
      startLiveTurn(detail.chat.id, run.id, options?.workspaceId ?? null);
    return detail;
  },
  instructions: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(agentInstructionsSchema, 'agent.instructions').get(
      `/projects/${projectId}/agent/instructions`,
      options,
    ),
  saveInstructions: async (projectId: string, text: string, options?: ApiRequestOptions) =>
    expecting(agentInstructionsSchema, 'agent.saveInstructions').put(
      `/projects/${projectId}/agent/instructions`,
      { text },
      options,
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
      onError: afterMutationError(
        ({ client, variables: vars }) => void refreshAgentChat(client, vars.chatId),
      ),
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
