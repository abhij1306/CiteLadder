import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  agentConnectors,
  connectorById,
  type ConnectorConfig,
} from '../config/agent-connectors.ts';
import type { Database } from '../db/database.ts';
import { ConnectorError, type ConnectorFetch } from '../connectors/http.ts';
import { McpRpcError, McpSession } from '../connectors/mcp-client.ts';
import {
  grantToken,
  markReauth,
  storeToolList,
  type Credential,
  type GrantRef,
} from '../connectors/tokens.ts';
import {
  cachedToolsSchema,
  callText,
  fetchToolList,
  namespaced,
  toolDefinition,
  type CachedTool,
  type ToolAccess,
} from '../connectors/tools.ts';
import { isAllowed, memberAllows } from '../connectors/allows.ts';
import { getLogger } from '../logging.ts';
import type { ConversationTool } from '../models/conversation.ts';
import type { Json, Scope } from './contracts.ts';
import { CHECK_FIRST } from './connector-writes.ts';
import { refused, type ToolOutcome } from './tools.ts';
import { bounded } from './turn-ending.ts';

const logger = getLogger('workers.agent.connectors');
type Entry = Readonly<{
  connector: ConnectorConfig;
  grant: GrantRef;
  tool: CachedTool;
  access: ToolAccess;
}>;
type Opened = Readonly<{ session: McpSession; credential: Credential }>;
type GrantRow = Readonly<{
  id: string;
  connector_id: string;
  status: string;
  tools: unknown;
  tools_fetched_at: Date | null;
}>;
const FAILURE_ADVICE = {
  connector_reauth: 'must be connected again in Settings. Say so, and answer without it.',
  connector_forbidden:
    'refused this for the connected account. Tell the person to check what that account may open there, and answer without it.',
  connector_rate_limited:
    'is limiting requests right now. Do not call it again in this reply; tell the person to try again in a few minutes.',
  connector_failed: 'did not answer. Answer without it.',
} as const;
type Failure = keyof typeof FAILURE_ADVICE;
const isAdvised = (code: string): code is Failure => Object.hasOwn(FAILURE_ADVICE, code);
const failureOf = (code: string): Failure => (isAdvised(code) ? code : 'connector_failed');
type Listed = Readonly<{ tools: CachedTool[]; failure: Failure | null }>;
type ConnectorTools = Listed & Readonly<{ connector: ConnectorConfig; grant: GrantRef }>;
type Missing = Readonly<{ connector: ConnectorConfig; failure: Failure }>;

type TurnInput = Readonly<{
  scope: Scope;
  io: ConnectorFetch;
  signal?: AbortSignal;
  off?: readonly string[];
  approved?: boolean;
}>;

async function currentTools(
  db: Database,
  { scope, row, io, signal, approved }: Omit<TurnInput, 'off'> & { row: GrantRow },
): Promise<ConnectorTools[]> {
  const connector = connectorById(row.connector_id);
  if (!connector) return [];
  const grant = { grantId: row.id, workspaceId: scope.workspaceId };
  if (row.status !== 'connected')
    return [{ connector, grant, tools: [], failure: 'connector_reauth' }];
  const age = row.tools_fetched_at ? Date.now() - row.tools_fetched_at.getTime() : Infinity;
  const stored = { tools: cachedToolsSchema.safeParse(row.tools).data ?? [], failure: null };
  if (age < agentConnectors.tool_list_ttl_seconds * 1000) return [{ connector, grant, ...stored }];
  const waitMs = approved
    ? agentConnectors.approved_tool_list_wait_ms
    : agentConnectors.tool_list_wait_ms;
  const refreshing = refreshedTools(db, { grant, connector, io, signal });
  const listed = await listedInTime(refreshing, { connector, waitMs });
  const isUsable = !listed.failure || !approved || listed.failure === 'connector_reauth';
  return [{ connector, grant, ...(isUsable ? listed : stored) }];
}

type Listing = Readonly<{
  grant: Entry['grant'];
  connector: Entry['connector'];
  io: ConnectorFetch;
  signal?: AbortSignal;
}>;

async function listedTools(
  db: Database,
  { grant, connector, io, signal }: Listing,
  rejected?: string,
): Promise<{ tools: CachedTool[]; revision: number }> {
  const { token, revision } = await grantToken(db, { ...grant, io, rejected });
  try {
    return { tools: await fetchToolList({ io, connector, token, signal }), revision };
  } catch (error) {
    if (!(error instanceof ConnectorError && error.code === 'connector_unauthorized')) throw error;
    if (rejected === undefined) return listedTools(db, { grant, connector, io, signal }, token);
    await markReauth(db, { ...grant, revision });
    throw new ConnectorError('connector_reauth');
  }
}

async function listedInTime(
  listing: Promise<Listed>,
  { connector, waitMs }: { connector: ConnectorConfig; waitMs: number },
): Promise<Listed> {
  const waited = new AbortController();
  const late = sleep(waitMs, null, { signal: waited.signal });
  try {
    const listed = await Promise.race([listing, late]);
    if (listed) return listed;
  } finally {
    waited.abort();
    late.catch(() => undefined);
  }
  logger.warning('connector_tool_list_slow', { connector_id: connector.id });
  return { tools: [], failure: 'connector_failed' };
}

async function refreshedTools(
  db: Database,
  { grant, connector, io, signal }: Listing,
): Promise<Listed> {
  try {
    const listing = { grant, connector, io, signal };
    const { tools, revision } = await listedTools(db, listing);
    await storeToolList(db, { ...grant, revision, tools });
    return { tools, failure: null };
  } catch (error) {
    if (signal?.aborted) throw error;
    const code = error instanceof ConnectorError ? error.code : 'unknown';
    logger.warning('connector_tool_list_failed', { connector_id: connector.id, error_code: code });
    return { tools: [], failure: failureOf(code) };
  }
}

const timedOut = (signal: AbortSignal) =>
  signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError';

const isRefusal = (error: unknown) =>
  (error instanceof ConnectorError || error instanceof McpRpcError) && error.refused;

class OutcomeUnknown extends Error {
  constructor(cause: unknown) {
    super('The connector did not confirm a write', { cause });
  }
}

function unknownOutcome({ connector }: Entry, error: unknown): ToolOutcome {
  logger.warning('connector_write_unconfirmed', {
    connector_id: connector.id,
    error_code: error instanceof ConnectorError ? error.code : 'unknown',
  });
  return {
    ...refused(
      'connector_outcome_unknown',
      `${connector.name} did not confirm this action. ${CHECK_FIRST}`,
    ),
    status: 'unknown',
  };
}

export class TurnConnectors {
  readonly #db: Database;
  readonly #io: ConnectorFetch;
  readonly #tools: ReadonlyMap<string, Entry>;
  readonly #missing: readonly Missing[];
  readonly #sessions = new Map<string, Promise<Opened>>();
  readonly #retired: Promise<Opened>[] = [];
  readonly #rejected = new Map<string, string>();
  readonly #credentials = new WeakMap<Promise<Opened>, Credential>();
  private constructor(
    { db, io }: Readonly<{ db: Database; io: ConnectorFetch }>,
    entries: readonly Entry[],
    missing: readonly Missing[],
  ) {
    this.#db = db;
    this.#io = io;
    this.#missing = missing;
    this.#tools = new Map(
      entries.map((entry) => [namespaced(entry.connector, entry.tool.name), entry]),
    );
  }
  static async open(db: Database, { off = [], ...turn }: TurnInput) {
    const { scope, io } = turn;
    const rows = await db
      .selectFrom('agent_connector_grants as grant')
      .innerJoin('agent_connector_enablements as enablement', (join) =>
        join
          .onRef('enablement.workspace_id', '=', 'grant.workspace_id')
          .onRef('enablement.connector_id', '=', 'grant.connector_id'),
      )
      .select([
        'grant.id',
        'grant.connector_id',
        'grant.status',
        'grant.tools',
        'grant.tools_fetched_at',
      ])
      .where('grant.workspace_id', '=', scope.workspaceId)
      .where('grant.user_id', '=', scope.userId)
      .where('grant.status', 'in', ['connected', 'needs_reauth'])
      .$if(off.length > 0, (query) => query.where('grant.connector_id', 'not in', off))
      .execute();
    const [lists, allows] = await Promise.all([
      Promise.all(rows.map((row) => currentTools(db, { ...turn, row }))),
      memberAllows(db, scope),
    ]);
    const allowed = new Set(allows.map((allow) => `${allow.connector_id}/${allow.tool_name}`));
    const access = (connector: ConnectorConfig, tool: CachedTool): ToolAccess => {
      if (tool.read_only) return 'read';
      return allowed.has(`${connector.id}/${tool.name}`) ? 'allowed' : 'card';
    };
    return new TurnConnectors(
      { db, io },
      lists
        .flat()
        .flatMap(({ connector, grant, tools }) =>
          tools.map((tool) => ({ connector, grant, tool, access: access(connector, tool) })),
        ),
      lists.flat().flatMap(({ connector, failure }) => (failure ? [{ connector, failure }] : [])),
    );
  }
  definitions(): ConversationTool[] {
    return [...this.#tools.values()].map(({ connector, tool, access }) =>
      toolDefinition(connector, { tool, access }),
    );
  }
  missing(): string | null {
    if (!this.#missing.length) return null;
    const lines = this.#missing.map(
      ({ connector, failure }) => `- ${connector.name} ${FAILURE_ADVICE[failure]}`,
    );
    return `Connectors without tools in this turn, for a request that needs one:\n${lines.join('\n')}`;
  }
  has(name: string) {
    return this.#tools.has(name);
  }
  writes(name: string) {
    const entry = this.#tools.get(name);
    return entry ? entry.access !== 'read' : undefined;
  }
  async cardFor(name: string, scope: Scope) {
    const entry = this.#tools.get(name);
    if (!entry || entry.access === 'read') return null;
    const card = { connector: entry.connector, tool: entry.tool };
    if (entry.access === 'card') return card;
    const ref = { ...scope, connectorId: entry.connector.id, tool: entry.tool.name };
    return (await isAllowed(this.#db, ref)) ? null : card;
  }
  #session(entry: Entry, signal: AbortSignal) {
    const id = entry.connector.id;
    const opening = this.#sessions.get(id);
    if (!opening) {
      const rejected = this.#rejected.get(id);
      const started: Promise<Opened> = grantToken(this.#db, {
        ...entry.grant,
        io: this.#io,
        rejected,
      }).then(async (credential) => {
        this.#credentials.set(started, credential);
        const session = await McpSession.open({
          io: this.#io,
          connector: entry.connector,
          token: credential.token,
          signal,
        });
        return { credential, session };
      });
      this.#sessions.set(id, started);
      started.catch(() => this.#retire(id, started));
      return started;
    }
    return opening;
  }
  #retire(id: string, opening: Promise<Opened>) {
    if (this.#sessions.get(id) !== opening) return;
    this.#sessions.delete(id);
    this.#retired.push(opening);
  }
  async #result(
    session: McpSession,
    { entry, args, signal }: { entry: Entry; args: Record<string, Json>; signal: AbortSignal },
  ) {
    try {
      const call = { name: entry.tool.name, arguments: args };
      return callText(await session.request('tools/call', call, signal));
    } catch (error) {
      if (entry.access === 'read' || isRefusal(error)) throw error;
      throw new OutcomeUnknown(error);
    }
  }
  async #invoke(entry: Entry, args: Record<string, Json>, signal: AbortSignal) {
    for (let retried = false; ; retried = true) {
      const opening = this.#session(entry, signal);
      try {
        const { session } = await opening; // NOSONAR
        return await this.#result(session, { entry, args, signal }); // NOSONAR
      } catch (error) {
        await this.#recover(entry, { opening, error, retried }); // NOSONAR
      }
    }
  }
  async #recover(
    entry: Entry,
    {
      opening,
      error,
      retried,
    }: Readonly<{ opening: Promise<Opened>; error: unknown; retried: boolean }>,
  ) {
    const id = entry.connector.id;
    const code = error instanceof ConnectorError ? error.code : null;
    if (code !== 'connector_unauthorized' && code !== 'connector_session_expired') throw error;
    const credential = this.#credentials.get(opening);
    if (retried && code === 'connector_unauthorized' && credential) {
      await markReauth(this.#db, { ...entry.grant, revision: credential.revision });
      throw new ConnectorError('connector_reauth');
    }
    if (retried) throw error;
    if (code === 'connector_unauthorized' && credential) this.#rejected.set(id, credential.token);
    this.#retire(id, opening);
  }
  async call(
    name: string,
    args: Record<string, Json>,
    { signal, maxChars }: { signal: AbortSignal; maxChars: number },
  ): Promise<ToolOutcome> {
    const entry = this.#tools.get(name);
    if (!entry)
      return refused('unknown_tool', `Unknown tool ${name}. Call one of the listed tools.`);
    try {
      const { text, isError } = await this.#invoke(entry, args, signal);
      const shown = bounded(text, maxChars, '\n[result truncated at its size bound]');
      return {
        status: isError ? 'failed' : 'completed',
        text: shown,
        refs: [],
        received: [],
        omissions:
          shown === text ? [] : [{ reason: 'tool_result_truncated', count: 1, sections: [] }],
        hash: createHash('sha256').update(text).digest('hex'),
        error: isError ? 'connector_tool_error' : '',
      };
    } catch (error) {
      if (signal.aborted && !timedOut(signal)) throw error;
      if (error instanceof OutcomeUnknown) return unknownOutcome(entry, error.cause);
      if (error instanceof McpRpcError)
        return refused('invalid_arguments', error.message.slice(0, 500));
      const code = error instanceof ConnectorError ? error.code : 'unknown';
      const failure = failureOf(code);
      if (failure === 'connector_failed')
        logger.warning('connector_call_failed', {
          connector_id: entry.connector.id,
          error_code: code,
        });
      return {
        ...refused(failure, `${entry.connector.name} ${FAILURE_ADVICE[failure]}`),
        status: 'failed',
      };
    }
  }
  async close() {
    const opened = await Promise.allSettled([...this.#sessions.values(), ...this.#retired]);
    await Promise.all(
      opened.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value.session.close()] : [],
      ),
    );
  }
}
