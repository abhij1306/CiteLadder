import { createHash } from 'node:crypto';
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
import { refused, type ToolOutcome } from './tools.ts';
import { bounded } from './turn-ending.ts';

const logger = getLogger('workers.agent.connectors');
type Entry = Readonly<{
  connector: ConnectorConfig;
  grant: GrantRef;
  tool: CachedTool;
  access: ToolAccess;
}>;
type Listed = Omit<Entry, 'access'>;
type Opened = Readonly<{ session: McpSession; credential: Credential }>;
type GrantRow = Readonly<{
  id: string;
  connector_id: string;
  tools: unknown;
  tools_fetched_at: Date | null;
}>;

async function currentTools(
  db: Database,
  {
    scope,
    row,
    io,
    signal,
  }: { scope: Scope; row: GrantRow; io: ConnectorFetch; signal?: AbortSignal },
) {
  const connector = connectorById(row.connector_id);
  if (!connector) return [];
  const grant = { grantId: row.id, workspaceId: scope.workspaceId };
  const age = row.tools_fetched_at ? Date.now() - row.tools_fetched_at.getTime() : Infinity;
  const tools =
    age < agentConnectors.tool_list_ttl_seconds * 1000
      ? (cachedToolsSchema.safeParse(row.tools).data ?? [])
      : await refreshedTools(db, { grant, connector, io, signal });
  return tools.map((tool): Listed => ({ connector, grant, tool }));
}

async function refreshedTools(
  db: Database,
  {
    grant,
    connector,
    io,
    signal,
  }: {
    grant: Entry['grant'];
    connector: Entry['connector'];
    io: ConnectorFetch;
    signal?: AbortSignal;
  },
) {
  try {
    const { token, revision } = await grantToken(db, { ...grant, io });
    const tools = await fetchToolList({ io, connector, token, signal });
    await storeToolList(db, { ...grant, revision, tools });
    return tools;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (!(error instanceof ConnectorError && error.code === 'connector_reauth'))
      logger.warning('connector_tool_list_failed', {
        connector_id: connector.id,
        error_code: error instanceof ConnectorError ? error.code : 'unknown',
      });
    return [];
  }
}

const timedOut = (signal: AbortSignal) =>
  signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError';

export class TurnConnectors {
  readonly #db: Database;
  readonly #io: ConnectorFetch;
  readonly #tools: ReadonlyMap<string, Entry>;
  readonly #sessions = new Map<string, Promise<Opened>>();
  readonly #retired: Promise<Opened>[] = [];
  readonly #rejected = new Map<string, string>();
  readonly #credentials = new WeakMap<Promise<Opened>, Credential>();
  private constructor(db: Database, io: ConnectorFetch, entries: readonly Entry[]) {
    this.#db = db;
    this.#io = io;
    this.#tools = new Map(
      entries.map((entry) => [namespaced(entry.connector, entry.tool.name), entry]),
    );
  }
  static async open(
    db: Database,
    {
      scope,
      io,
      signal,
      off = [],
    }: { scope: Scope; io: ConnectorFetch; signal?: AbortSignal; off?: readonly string[] },
  ) {
    const rows = await db
      .selectFrom('agent_connector_grants as grant')
      .innerJoin('agent_connector_enablements as enablement', (join) =>
        join
          .onRef('enablement.workspace_id', '=', 'grant.workspace_id')
          .onRef('enablement.connector_id', '=', 'grant.connector_id'),
      )
      .select(['grant.id', 'grant.connector_id', 'grant.tools', 'grant.tools_fetched_at'])
      .where('grant.workspace_id', '=', scope.workspaceId)
      .where('grant.user_id', '=', scope.userId)
      .where('grant.status', '=', 'connected')
      .$if(off.length > 0, (query) => query.where('grant.connector_id', 'not in', off))
      .execute();
    const [lists, allows] = await Promise.all([
      Promise.all(rows.map((row) => currentTools(db, { scope, row, io, signal }))),
      memberAllows(db, scope),
    ]);
    const allowed = new Set(allows.map((allow) => `${allow.connector_id}/${allow.tool_name}`));
    const access = ({ connector, tool }: Listed): ToolAccess => {
      if (tool.read_only) return 'read';
      return allowed.has(`${connector.id}/${tool.name}`) ? 'allowed' : 'card';
    };
    return new TurnConnectors(
      db,
      io,
      lists.flat().map((entry) => ({ ...entry, access: access(entry) })),
    );
  }
  definitions(): ConversationTool[] {
    return [...this.#tools.values()].map(({ connector, tool, access }) =>
      toolDefinition(connector, { tool, access }),
    );
  }
  has(name: string) {
    return this.#tools.has(name);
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
  async #invoke(entry: Entry, args: Record<string, Json>, signal: AbortSignal) {
    const call = { name: entry.tool.name, arguments: args };
    for (let retried = false; ; retried = true) {
      const opening = this.#session(entry, signal);
      try {
        const { session } = await opening; // NOSONAR
        return await session.request('tools/call', call, signal); // NOSONAR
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
      const { text, isError } = callText(await this.#invoke(entry, args, signal));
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
      if (error instanceof McpRpcError)
        return refused('invalid_arguments', error.message.slice(0, 500));
      if (error instanceof ConnectorError && error.code === 'connector_reauth')
        return refused(
          'connector_reauth',
          `${entry.connector.name} must be connected again in Settings. Answer without it.`,
        );
      logger.warning('connector_call_failed', {
        connector_id: entry.connector.id,
        error_code: error instanceof ConnectorError ? error.code : 'unknown',
      });
      return {
        ...refused(
          'connector_failed',
          `${entry.connector.name} did not answer. Answer without it.`,
        ),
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
