import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { subjectXactLock } from '../db/advisory-lock.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { notFound } from '../errors.ts';
import { shortenedAtWord } from '../shortened-text.ts';
import { acceptForAgent } from '../opportunities/action-decisions.ts';
import { authorize } from './access.ts';
import {
  agentPolicy,
  AgentError,
  admittedBudget,
  type Chat,
  type Run,
  type Scope,
  type SkillCatalog,
  type Json,
} from './contracts.ts';
import {
  enqueuePageFetch,
  pageFetchActive,
  pageFetchByRequest,
  pageFetchPayloadSchema,
  pageTurnKey,
  type PageFetchPayload,
} from '../page-documents/keys.ts';
import { resolvePageTarget } from '../page-documents/target.ts';
import {
  buildManifest,
  type ContextPackage,
  type ContextReader,
  type Manifest,
} from './context.ts';
import { active, endInterrupted, terminal } from './queue.ts';
import { appendMessage, appendRecoveryReply, getChat, requireChatRoom } from './messages.ts';
import { memberConnectorsOff } from './connector-choices.ts';
import { requestedPageUrl } from './page-url.ts';
import { fetchesPage } from './skills.ts';
import type { WorkflowCatalog } from './workflows.ts';
import { agentReasoningEffortSchema } from '@citeladder/contracts/agent';
import { newChatChoice, turnChoice, type ModelChoice } from './model-choice.ts';
import { admitTurn, chatRefs, replayedRun, sameRefs, type TurnInput } from './turn-request.ts';

export type AdmittedModel = Pick<Run, 'requested_model'>;
/** Admission owns the model configuration check and abuse capacity, in this transaction.
 * It is injected deliberately, with no default. */
export type Admission = (db: Database, scope: Scope, model: string) => Promise<AdmittedModel>;
/**
 * Creates or reuses the Action a new page chat works on, in the chat's own
 * transaction, so a refused admission leaves no Action behind. Returns its id.
 */
type AttachChatAction = (trx: Database) => Promise<string>;
type TurnContext = { refs: Record<string, Json>; package: ContextPackage };
type Admitted = ReturnType<typeof admitTurn> & { chosen: Workflow | undefined };
type AdmittedTurn = Admitted & { context: TurnContext };
async function requireNoActiveRun(db: Database, chat: Chat) {
  const run = await db
    .selectFrom('agent_runs')
    .select('id')
    .where('workspace_id', '=', chat.workspace_id)
    .where('chat_id', '=', chat.id)
    .where('status', 'in', active)
    .executeTakeFirst();
  if (run) throw new AgentError('agent_run_active');
}
export async function requireIdle(db: Database, chat: Chat) {
  await requireNoActiveRun(db, chat);
  if (await pageFetchActive(db, chat.workspace_id, chat.id))
    throw new AgentError('agent_run_active');
}

type Workflow = NonNullable<ReturnType<WorkflowCatalog['byId']['get']>>;
function mentionsOf(manifest: Manifest) {
  return manifest.mentions.map((action) => ({
    kind: 'action',
    id: action.id,
    label: action.target_label,
  }));
}
function userSkillSource(skillId: string | null | undefined) {
  if (skillId) return 'user';
  return skillId === null ? 'automatic' : null;
}
function skillSource(
  explicit: string | null | undefined,
  pinned: string | null,
  id: string | null,
) {
  if (explicit) return 'user';
  if (pinned && explicit !== null) return 'chat';
  return id ? 'action' : null;
}

export class AgentStore {
  readonly db: Database;
  readonly dependencies: {
    admission: Admission;
    context: ContextReader;
    catalog: SkillCatalog;
    registryVersion: string;
    timeoutSeconds: number;
    /** Closes a failed turn's unanswered model calls, for a Stop on a turn whose lease lapsed. */
    reconcile: (db: Database, run: Run) => Promise<void>;
  };
  constructor(db: Database, dependencies: AgentStore['dependencies']) {
    this.db = db;
    this.dependencies = dependencies;
  }
  private workflowFor(workflowId: string | undefined) {
    if (!workflowId) return undefined;
    const chosen = this.dependencies.catalog.workflows?.byId.get(workflowId);
    if (!chosen) throw new AgentError('agent_workflow_unavailable');
    return chosen;
  }
  private startsWithFetch(workflow: Workflow | undefined) {
    const skill = workflow ? this.dependencies.catalog.skills.get(workflow.skill_id) : undefined;
    return skill !== undefined && fetchesPage(skill);
  }
  private admitted(scope: Scope, raw: TurnInput, chosen: Workflow | undefined): Admitted {
    return { ...admitTurn(scope, chosen ? { ...raw, skillId: chosen.skill_id } : raw), chosen };
  }
  private admittedTurn(scope: Scope, raw: TurnInput) {
    const chosen = this.workflowFor(raw.workflowId);
    if (this.startsWithFetch(chosen)) throw new AgentError('agent_workflow_unavailable');
    return this.admitted(scope, raw, chosen);
  }
  private async lockWorkspace(trx: Database, scope: Scope) {
    await authorize(trx, scope);
    await subjectXactLock(trx, `agent-enqueue:${scope.workspaceId}`);
  }
  /**
   * A new chat. A page workflow (`optimize_page`) commits the chat and its
   * page fetch, and no turn: the fetch queues the turn once the page is read,
   * so a failed fetch never calls a model (B73). Any other request commits its
   * first turn. `attach` (page chats only) names the chat's Action from inside
   * that transaction (Analyze a page).
   */
  async create(
    scope: Scope,
    raw: TurnInput,
    attach?: AttachChatAction,
  ): Promise<{ chatId: string; run: Run | null }> {
    const chosen = this.workflowFor(raw.workflowId);
    if (this.startsWithFetch(chosen) && chosen)
      return this.startPageChat(scope, raw, chosen, attach);
    if (attach) throw new AgentError('agent_workflow_unavailable');
    const run = await this.enqueue(scope, raw);
    return { chatId: run.chat_id, run };
  }
  async enqueue(scope: Scope, raw: TurnInput): Promise<Run> {
    const admitted = this.admittedTurn(scope, raw);
    const read = await this.turnContext(this.db, scope, admitted);
    if (read.kind === 'replay') return read.run;
    return inTransaction(this.db, (trx) =>
      this.queueAdmitted(trx, scope, { ...admitted, context: read.context }),
    );
  }
  async enqueueWith(trx: Database, scope: Scope, raw: TurnInput): Promise<Run> {
    const admitted = this.admittedTurn(scope, raw);
    const read = await this.turnContext(trx, scope, admitted);
    if (read.kind === 'replay') return read.run;
    return this.queueAdmitted(trx, scope, { ...admitted, context: read.context });
  }
  private async turnContext(
    db: Database,
    scope: Scope,
    { input, hash }: Admitted,
  ): Promise<{ kind: 'replay'; run: Run } | { kind: 'fresh'; context: TurnContext }> {
    await authorize(db, scope);
    const run = await replayedRun(db, scope, { key: input.key, hash });
    if (run) return { kind: 'replay', run };
    let refs = input.refs ?? {};
    if (input.chatId) {
      const chat = await getChat(db, scope, input.chatId);
      try {
        await this.requireOpenTurn(db, chat);
      } catch (error) {
        const raced = await replayedRun(db, scope, { key: input.key, hash });
        if (raced) return { kind: 'replay', run: raced };
        throw error;
      }
      refs = chatRefs(chat);
    }
    const pack = await this.dependencies.context(db, scope, refs, input.message);
    return { kind: 'fresh', context: { refs, package: pack } };
  }
  private async queueAdmitted(trx: Database, scope: Scope, turn: AdmittedTurn) {
    await this.lockWorkspace(trx, scope);
    const replay = await replayedRun(trx, scope, { key: turn.input.key, hash: turn.hash });
    return replay ?? this.newTurn(trx, scope, turn);
  }
  private async requireOpenTurn(db: Database, chat: Chat) {
    if (chat.archived_at) throw notFound('Chat');
    await requireIdle(db, chat);
    if (chat.turn_count >= agentPolicy.chat_turn_limit) throw new AgentError('agent_turn_limit');
  }
  private async newTurn(
    trx: Database,
    scope: Scope,
    { input, hash, chosen, context }: AdmittedTurn,
  ) {
    const chat = input.chatId
      ? await getChat(trx, scope, input.chatId, true)
      : await this.createChat(trx, scope, input);
    await this.requireOpenTurn(trx, chat);
    await requireChatRoom(trx, chat, input);
    const refs = chatRefs(chat);
    if (!sameRefs(refs, context.refs)) throw new AgentError('agent_run_active');
    const choice = await turnChoice(trx, scope, chat, input.choice ?? {});
    const admitted = await this.dependencies.admission(trx, scope, choice.model);
    const manifest = await buildManifest(
      trx,
      scope,
      {
        refs,
        request: input.message,
        actionId: chat.action_id,
        mentionIds: input.mentionIds ?? [],
      },
      context.package,
    );
    const skill = this.turnSkill(chat, input.skillId, manifest.action?.skill_id ?? null);
    const workflow =
      chosen ?? (input.chatId ? await this.inheritedWorkflow(trx, chat, skill.id) : undefined);
    const message = await appendMessage(trx, chat, {
      role: 'user',
      content: input.message,
      userId: scope.userId,
      skillId: input.skillId,
      skillSource: userSkillSource(input.skillId),
      mentions: mentionsOf(manifest),
      attachments: input.attachments ?? [],
    });
    return this.queueTurn(trx, scope, {
      chat,
      messageId: message.id,
      key: input.key,
      hash,
      admitted,
      skill,
      workflow,
      manifest: { ...manifest, ...(input.approved && { approved: input.approved }) },
      choice,
      pinnedSkillId: input.skillId === undefined ? chat.pinned_skill_id : input.skillId,
      connectorsOff: input.connectorsOff,
    });
  }
  private async queueTurn(
    trx: Database,
    scope: Scope,
    turn: {
      chat: Chat;
      messageId: string;
      key: string;
      hash: string;
      admitted: AdmittedModel;
      skill: Awaited<ReturnType<AgentStore['turnSkill']>>;
      workflow: Workflow | undefined;
      manifest: Manifest;
      choice: ModelChoice;
      pinnedSkillId: string | null;
      connectorsOff?: string[];
    },
  ) {
    const { chat, skill, workflow, manifest } = turn;
    const now = new Date();
    const run = await trx
      .insertInto('agent_runs')
      .values({
        id: randomUUID(),
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        chat_id: chat.id,
        user_message_id: turn.messageId,
        user_id: scope.userId,
        idempotency_key: turn.key,
        request_fingerprint: turn.hash,
        requested_skill_id: skill.id,
        requested_skill_source: skill.source,
        context_manifest: {
          ...manifest,
          ...(workflow
            ? { workflow: { id: workflow.id, format_id: workflow.format_id ?? null } }
            : {}),
        },
        budget: admittedBudget(this.dependencies.timeoutSeconds, turn.choice.effort),
        runtime_version: agentPolicy.runtime_version,
        protocol_version: agentPolicy.protocol_version,
        registry_version: this.dependencies.registryVersion,
        skill_catalog_version: this.dependencies.catalog.version,
        requested_model: turn.admitted.requested_model,
        max_attempts: agentPolicy.run_max_attempts,
        status: 'queued',
        priority: 0,
        randomized_position: 0,
        attempt_count: 0,
        available_at: sql<Date>`clock_timestamp()`,
        lease_owner: null,
        lease_expires_at: null,
        heartbeat_at: null,
        error_code: '',
        error_detail: '',
        created_at: now,
        updated_at: now,
        completed_at: null,
        skill_id: null,
        skill_source: null,
        skill_version: null,
        steps_used: 0,
        cancelled_at: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('agent_chats')
      .set({
        turn_count: chat.turn_count + 1,
        pinned_skill_id: turn.pinnedSkillId,
        model: turn.choice.model,
        reasoning_effort: turn.choice.effort,
        ...(turn.connectorsOff && {
          connectors_off: memberConnectorsOff(chat, {
            userId: scope.userId,
            off: turn.connectorsOff,
          }),
        }),
        last_activity_at: now,
        updated_at: now,
      })
      .where('id', '=', chat.id)
      .where('workspace_id', '=', scope.workspaceId)
      .execute();
    return run;
  }
  private async requestedPage(trx: Database, scope: Scope, input: TurnInput) {
    const named = input.refs?.target_url;
    if (typeof named === 'string' && named.trim()) return named;
    if (input.actionId) {
      const action = await trx
        .selectFrom('actions')
        .select('target_url')
        .where('workspace_id', '=', scope.workspaceId)
        .where('project_id', '=', scope.projectId)
        .where('id', '=', input.actionId)
        .executeTakeFirst();
      if (action?.target_url) return action.target_url;
    }
    const project = await trx
      .selectFrom('projects')
      .select('website_url')
      .where('workspace_id', '=', scope.workspaceId)
      .where('id', '=', scope.projectId)
      .executeTakeFirstOrThrow();
    return requestedPageUrl(input.message, project.website_url);
  }
  private async replayedPageChat(trx: Database, scope: Scope, key: string, hash: string) {
    const task = await pageFetchByRequest(trx, scope.workspaceId, key);
    if (!task) return undefined;
    if (task.project_id !== scope.projectId) throw notFound('Run');
    const payload = pageFetchPayloadSchema.parse(task.payload);
    if (payload.user_id !== scope.userId || payload.request_fingerprint !== hash)
      throw new AgentError('agent_idempotency_conflict');
    const run = await trx
      .selectFrom('agent_runs')
      .selectAll()
      .where('workspace_id', '=', scope.workspaceId)
      .where('idempotency_key', '=', pageTurnKey(task.id))
      .executeTakeFirst();
    return { chatId: payload.chat_id, run: run ?? null };
  }
  private async replayedCreate(db: Database, scope: Scope, request: { key: string; hash: string }) {
    const run = await replayedRun(db, scope, request);
    if (run) return { chatId: run.chat_id, run };
    return this.replayedPageChat(db, scope, request.key, request.hash);
  }
  private async pageContext(db: Database, scope: Scope, input: TurnInput) {
    const page = await resolvePageTarget(db, scope, {
      url: await this.requestedPage(db, scope, input),
      actionId: input.actionId ?? null,
    });
    const refs = { ...input.refs, target_url: page.url };
    const pack = await this.dependencies.context(db, scope, refs, input.message);
    return { page, context: { refs, package: pack } satisfies TurnContext };
  }
  private async startPageChat(
    scope: Scope,
    raw: TurnInput,
    chosen: Workflow,
    attach: AttachChatAction | undefined,
  ) {
    const admitted = this.admitted(scope, raw, chosen);
    const { hash } = admitted;
    const request = { key: admitted.input.key, hash };
    if (!attach) {
      await authorize(this.db, scope);
      const replayed = await this.replayedCreate(this.db, scope, request);
      if (replayed) return replayed;
    }
    const early = attach ? undefined : await this.pageContext(this.db, scope, admitted.input);
    return inTransaction(this.db, async (trx) => {
      await this.lockWorkspace(trx, scope);
      const replayed = await this.replayedCreate(trx, scope, request);
      if (replayed) return replayed;
      const input = attach ? { ...admitted.input, actionId: await attach(trx) } : admitted.input;
      const { page, context } = early ?? (await this.pageContext(trx, scope, input));
      const choice = newChatChoice(input.choice ?? {});
      const { requested_model } = await this.dependencies.admission(trx, scope, choice.model);
      const manifest = await buildManifest(
        trx,
        scope,
        {
          refs: context.refs,
          request: input.message,
          actionId: input.actionId ?? null,
          mentionIds: input.mentionIds ?? [],
        },
        context.package,
      );
      const chat = await this.createChat(trx, scope, { ...input, refs: context.refs });
      const message = await appendMessage(trx, chat, {
        role: 'user',
        content: input.message,
        userId: scope.userId,
        skillId: chosen.skill_id,
        skillSource: userSkillSource(chosen.skill_id),
        mentions: mentionsOf(manifest),
        attachments: input.attachments ?? [],
      });
      await enqueuePageFetch(trx, scope, {
        chat_id: chat.id,
        url: page.url,
        site_url_id: page.siteUrlId,
        action_id: chat.action_id,
        user_message_id: message.id,
        user_id: scope.userId,
        request_key: input.key,
        request_fingerprint: hash,
        requested_model,
        workflow_id: chosen.id,
        mention_ids: input.mentionIds ?? [],
      });
      return { chatId: chat.id, run: null };
    });
  }
  /**
   * The first turn of a page chat, queued by its page fetch once the page is
   * read, in the fetch's terminal transaction. It answers the chat's first
   * message with the model admission chose, and its context names the
   * snapshot, so every later turn reads the fetched page's checks too.
   */
  async queueFetchedTurn(
    trx: Database,
    fetch: { taskId: string; workspaceId: string; projectId: string; payload: PageFetchPayload },
    snapshotId: string,
  ) {
    const { payload } = fetch;
    const scope = {
      workspaceId: fetch.workspaceId,
      projectId: fetch.projectId,
      userId: payload.user_id,
    };
    const workflow = this.workflowFor(payload.workflow_id);
    await authorize(trx, scope);
    const read = await getChat(trx, scope, payload.chat_id);
    const message = await trx
      .selectFrom('agent_messages')
      .select(['id', 'content'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('chat_id', '=', read.id)
      .where('id', '=', payload.user_message_id)
      .executeTakeFirstOrThrow();
    const refs = { ...chatRefs(read), page_snapshot_reference: { snapshot_id: snapshotId } };
    const pack = await this.dependencies.context(trx, scope, refs, message.content);
    await this.lockWorkspace(trx, scope);
    const chat = await getChat(trx, scope, payload.chat_id, true);
    if (chat.archived_at) throw notFound('Chat');
    await requireNoActiveRun(trx, chat);
    if (!sameRefs(chatRefs(chat), chatRefs(read))) throw new AgentError('agent_run_active');
    await trx
      .updateTable('agent_chats')
      .set({ context_refs: refs })
      .where('workspace_id', '=', scope.workspaceId)
      .where('id', '=', chat.id)
      .execute();
    const manifest = await buildManifest(
      trx,
      scope,
      {
        refs,
        request: message.content,
        actionId: chat.action_id,
        mentionIds: payload.mention_ids,
      },
      pack,
    );
    return this.queueTurn(trx, scope, {
      chat,
      messageId: message.id,
      key: pageTurnKey(fetch.taskId),
      hash: payload.request_fingerprint,
      admitted: { requested_model: payload.requested_model },
      choice: {
        model: chat.model,
        effort: agentReasoningEffortSchema.parse(chat.reasoning_effort),
      },
      skill: this.turnSkill(chat, workflow?.skill_id ?? null, manifest.action?.skill_id ?? null),
      workflow,
      manifest,
      pinnedSkillId: chat.pinned_skill_id,
    });
  }
  archive(scope: Scope, chatId: string) {
    return this.db.transaction().execute(async (trx) => {
      await authorize(trx, scope);
      const chat = await getChat(trx, scope, chatId, true);
      await requireIdle(trx, chat);
      await trx
        .updateTable('agent_chats')
        .set({ archived_at: new Date(), updated_at: new Date() })
        .where('id', '=', chat.id)
        .where('workspace_id', '=', scope.workspaceId)
        .execute();
    });
  }
  private async createChat(db: Database, scope: Scope, input: TurnInput) {
    if (input.actionId) await acceptForAgent(db, scope, input.actionId, scope.userId);
    const now = new Date();
    const choice = newChatChoice(input.choice ?? {});
    const off = input.connectorsOff ?? [];
    return db
      .insertInto('agent_chats')
      .values({
        id: randomUUID(),
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        created_by_user_id: scope.userId,
        title: shortenedAtWord(input.message, agentPolicy.chat_title_max_chars),
        action_id: input.actionId ?? null,
        context_refs: input.refs ?? {},
        pinned_skill_id: input.skillId ?? null,
        model: choice.model,
        reasoning_effort: choice.effort,
        connectors_off: memberConnectorsOff({ connectors_off: off }, { userId: scope.userId, off }),
        turn_count: 0,
        created_at: now,
        updated_at: now,
        last_activity_at: now,
        archived_at: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }
  private async inheritedWorkflow(db: Database, chat: Chat, skillId: string | null) {
    const latest = await db
      .selectFrom('agent_runs')
      .select(sql<string | null>`context_manifest -> 'workflow' ->> 'id'`.as('workflow_id'))
      .where('workspace_id', '=', chat.workspace_id)
      .where('chat_id', '=', chat.id)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    const workflow = latest?.workflow_id
      ? this.dependencies.catalog.workflows?.byId.get(latest.workflow_id)
      : undefined;
    return workflow?.skill_id === skillId ? workflow : undefined;
  }
  private turnSkill(chat: Chat, explicit: string | null | undefined, actionSkill: string | null) {
    const catalog = this.dependencies.catalog.skills;
    const id =
      explicit ??
      (explicit === null ? null : chat.pinned_skill_id) ??
      (actionSkill && catalog.has(actionSkill) ? actionSkill : null);
    if (id && !catalog.has(id)) throw new AgentError('agent_skill_unknown');
    return { id, source: skillSource(explicit, chat.pinned_skill_id, id) };
  }
  cancel(scope: Scope, chatId: string, runId: string) {
    return this.db.transaction().execute(async (trx) => {
      await authorize(trx, scope);
      const run = await trx
        .selectFrom('agent_runs')
        .selectAll()
        .select(sql<boolean>`coalesce(lease_expires_at <= clock_timestamp(), false)`.as('lapsed'))
        .where('workspace_id', '=', scope.workspaceId)
        .where('project_id', '=', scope.projectId)
        .where('chat_id', '=', chatId)
        .where('id', '=', runId)
        .forUpdate()
        .executeTakeFirst();
      if (!run) throw notFound('Run');
      if (terminal.includes(run.status)) return;
      // A turn whose instance died ends as recovery would end it.
      if (run.lapsed) {
        await endInterrupted(trx, run, this.dependencies.reconcile);
        return;
      }
      await trx
        .updateTable('agent_runs')
        .set({
          status: 'cancelled',
          cancelled_at: new Date(),
          completed_at: new Date(),
          error_code: 'cancelled',
          updated_at: new Date(),
          lease_owner: null,
          lease_expires_at: null,
        })
        .where('id', '=', run.id)
        .where('workspace_id', '=', scope.workspaceId)
        .execute();
      await appendRecoveryReply(trx, run, 'cancelled');
    });
  }
}
