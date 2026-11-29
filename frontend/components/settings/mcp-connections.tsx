import { CopyButton } from '@/components/ui/copy-button';
import { Inline, Stack } from '@/components/ui/layout';
import { SectionDescription, SectionHeader, SectionTitle } from '@/components/ui/section';
import { CodeToken, Text } from '@/components/ui/typography';
import { CodeWell } from '@/components/ui/well';
import { claudeCodeCommand, MCP_SERVER_URL, mcpServersJson } from '@/lib/config/mcp-clients';

function Snippet({ label, value }: Readonly<{ label: string; value: string }>) {
  return (
    <Stack as="section" gap="compact">
      <Inline className="flex-wrap justify-between">
        <Text as="h3" variant="label">
          {label}
        </Text>
        <CopyButton value={value} variant="quiet" copiedLabel={`${label} copied`}>
          Copy
        </CopyButton>
      </Inline>
      <CodeWell>{value}</CodeWell>
    </Stack>
  );
}

/**
 * How to connect an MCP client to this install. The server authenticates MCP
 * requests with the static bearer token in its `MCP_TOKEN` environment
 * variable, so there is no per-client grant to list or revoke: rotating the
 * token disconnects every client.
 */
export function McpConnections() {
  return (
    <Stack gap="section">
      <Stack as="section" gap="compact">
        <SectionHeader>
          <SectionTitle>Connect an AI assistant</SectionTitle>
          <SectionDescription>
            Read your CiteLadder data from Claude Code, Claude Desktop, Cursor or any MCP client
            that speaks streamable HTTP, and make the changes you confirm.
          </SectionDescription>
        </SectionHeader>
        <Inline>
          <Text variant="label" wrap="nowrap">
            MCP URL
          </Text>
          <CodeToken>{MCP_SERVER_URL}</CodeToken>
          <CopyButton value={MCP_SERVER_URL} variant="quiet" copiedLabel="MCP URL copied">
            Copy
          </CopyButton>
        </Inline>
        <Text as="p" variant="body">
          Clients authenticate with the bearer token set in the server&apos;s <code>MCP_TOKEN</code>{' '}
          environment variable; replace <code>&lt;MCP_TOKEN&gt;</code> below with that value. MCP is
          off while <code>MCP_TOKEN</code> is unset.
        </Text>
      </Stack>
      <Snippet label="Claude Code" value={claudeCodeCommand()} />
      <Snippet label="MCP client configuration" value={mcpServersJson()} />
    </Stack>
  );
}
