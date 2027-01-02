# CiteLadder plugin

The official plugin for [CiteLadder Cloud](https://citeladder.com). It connects your AI
assistant to the hosted CiteLadder MCP server and adds three review skills:

- `ai-visibility-review`: where buyer questions fail to produce a useful mention of your brand, and the next fix
- `ai-search-change-review`: what changed in AI search visibility over a time window
- `technical-seo-triage`: the technical defects that matter, with fixes an engineer can implement

It needs a CiteLadder account with a set-up project. The connection signs in through your
browser (OAuth) and is read-only: prompts, audits, crawls and Actions are managed in the
CiteLadder app.

Server URL:

```text
https://api.citeladder.com/mcp
```

## Install

| Client | How |
|---|---|
| ChatGPT | Install the [CiteLadder plugin](https://chatgpt.com/plugins/plugin_asdk_app_6b04f8e29ee481919d3827248811c8f4), then sign in to CiteLadder. |
| Claude | Install the [CiteLadder plugin](https://claude.ai/plugins/id/plugin_01GtWEAPVRKZ4nhVF5K1HJgy), then sign in to CiteLadder. |
| Claude Code | `/plugin marketplace add abhij1306/CiteLadder`, then `/plugin install citeladder@citeladder`, and `/mcp` to sign in. |
| Codex | `codex plugin marketplace add abhij1306/CiteLadder`, or add the URL under `[mcp_servers.citeladder]` in `~/.codex/config.toml` and run `codex mcp login citeladder`. |
| Cursor | Install the CiteLadder plugin from the Cursor marketplace, or add `{ "mcpServers": { "citeladder": { "url": "https://api.citeladder.com/mcp" } } }` to `~/.cursor/mcp.json`. Sign in when prompted. |
| Grok | [grok.com/connectors](https://grok.com/connectors) → **New Connector → Custom**, paste the URL and sign in. |

Any client that supports remote MCP servers (Streamable HTTP) with browser sign-in works the
same way. Setup help: [citeladder.com/platform/mcp](https://citeladder.com/platform/mcp).

## No account?

[CiteLadder Skills](https://github.com/abhij1306/CiteLadder-skills) is the free, MIT-licensed
companion: the same method as skills that run on your own DataForSEO and Firecrawl connections.
Self-hosting CiteLadder? Its own MCP server is at `/mcp`; see the [main README](../../README.md#connect-an-ai-assistant-mcp).

## Files

- `plugin.json` and `mcp.json`: the portable manifest (ChatGPT, Codex and other Agent Plugins hosts)
- `.claude-plugin/plugin.json`: the Claude Code manifest, pointing at the same `mcp.json`
- `.cursor-plugin/plugin.json`: the Cursor manifest, with the same server URL inline; the repo-root `.cursor-plugin/marketplace.json` points Cursor at this folder
- `skills/`: the review skills
