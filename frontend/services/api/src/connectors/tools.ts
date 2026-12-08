import { z } from 'zod';
import type { ConnectorConfig } from '../config/agent-connectors.ts';
import { agentConnectors, connectorById } from '../config/agent-connectors.ts';
import type { ConversationTool } from '../models/conversation.ts';
import { ConnectorError } from './http.ts';
import { McpSession, type SessionOptions } from './mcp-client.ts';

const TOOL_NAME = /^[A-Za-z0-9_-]{1,46}$/u;
const SEPARATOR = '__';

const listedTool = z.object({
  name: z.string().regex(TOOL_NAME),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.looseObject({ type: z.literal('object') }),
  annotations: z
    .looseObject({ title: z.string().optional(), readOnlyHint: z.boolean().optional() })
    .optional(),
});
const toolPage = z.object({ tools: z.array(z.unknown()), nextCursor: z.string().optional() });
const jsonObject = z.record(z.string(), z.json());

const cachedToolSchema = z
  .strictObject({
    name: z.string().regex(TOOL_NAME),
    title: z.string().optional(),
    description: z.string(),
    input_schema: jsonObject,
    read_only: z.boolean(),
  })
  .transform((tool) => ({ ...tool, title: tool.title?.trim() || tool.name }));
export type CachedTool = z.infer<typeof cachedToolSchema>;
export const cachedToolsSchema = z.array(cachedToolSchema);

function cached(raw: unknown): CachedTool | null {
  const tool = listedTool.safeParse(raw);
  if (!tool.success) return null;
  const schema = jsonObject.safeParse(tool.data.inputSchema);
  if (!schema.success) return null;
  return {
    name: tool.data.name,
    title:
      [tool.data.title, tool.data.annotations?.title, tool.data.name]
        .find((title) => title?.trim())
        ?.trim()
        .slice(0, agentConnectors.tool_title_max_chars) ?? tool.data.name,
    description: (tool.data.description ?? '').slice(0, agentConnectors.tool_description_max_chars),
    input_schema: schema.data,
    read_only: tool.data.annotations?.readOnlyHint === true,
  };
}

async function listTools(session: McpSession, { only_tools }: ConnectorConfig) {
  const tools: CachedTool[] = [];
  let cursor: string | undefined;
  for (let count = 0; count < agentConnectors.tool_list_max_pages; count++) {
    const page = await session.request('tools/list', cursor ? { cursor } : {}); // NOSONAR
    const listed = toolPage.safeParse(page);
    if (!listed.success) throw new ConnectorError('connector_protocol', 'Invalid MCP tool list');
    const listedTools = listed.data.tools.flatMap((raw) => cached(raw) ?? []);
    tools.push(...listedTools.filter((tool) => !only_tools || only_tools.includes(tool.name)));
    cursor = listed.data.nextCursor;
    if (!cursor) break;
  }
  return tools.slice(0, agentConnectors.max_tools_per_connector);
}

export async function fetchToolList(options: SessionOptions) {
  const session = await McpSession.open(options);
  try {
    return await listTools(session, options.connector);
  } finally {
    await session.close();
  }
}

export function isConnectorTool(name: string) {
  const at = name.indexOf(SEPARATOR);
  return at > 0 && connectorById(name.slice(0, at)) !== undefined;
}

export function namespaced(connector: Pick<ConnectorConfig, 'id'>, tool: string) {
  return `${connector.id}${SEPARATOR}${tool}`;
}

export type ToolAccess = 'read' | 'allowed' | 'card';

function accessNote(access: ToolAccess) {
  switch (access) {
    case 'read':
      return 'read only';
    case 'allowed':
      return 'changes data there; the person always allows this tool';
    case 'card':
      return 'changes data there; calling it shows the person a card and runs only on their approval';
    default: {
      const unknown: never = access;
      throw new Error(`Unknown tool access ${String(unknown)}`);
    }
  }
}

export function toolDefinition(
  connector: Pick<ConnectorConfig, 'id' | 'name'>,
  { tool, access }: { tool: CachedTool; access: ToolAccess },
): ConversationTool {
  return {
    name: namespaced(connector, tool.name),
    description: `${connector.name} (outside CiteLadder, ${accessNote(access)}): ${tool.description}`,
    input_schema: tool.input_schema,
  };
}

const callResult = z.object({
  content: z.array(z.unknown()).default([]),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
});
const textBlock = z.object({ type: z.literal('text'), text: z.string() });
const otherBlock = z.object({ type: z.string() });

export function callText(result: unknown) {
  const parsed = callResult.safeParse(result);
  if (!parsed.success) throw new ConnectorError('connector_protocol', 'Invalid MCP tool result');
  let hasText = false;
  const parts = parsed.data.content.map((block) => {
    const text = textBlock.safeParse(block);
    if (!text.success)
      return `[${otherBlock.safeParse(block).data?.type ?? 'unknown'} content omitted]`;
    hasText = true;
    return text.data.text;
  });
  if (!hasText && parsed.data.structuredContent !== undefined)
    parts.push(JSON.stringify(parsed.data.structuredContent));
  return { text: parts.join('\n\n'), isError: parsed.data.isError === true };
}
