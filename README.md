<div align="center">

<img src=".github/assets/site-health-overview.png" alt="CiteLadder Site health: Web fundamentals and AEO readiness scores with issues by severity" width="820" />

# CiteLadder

**Open-source AI search visibility (GEO / AEO) you can self-host.**

Know what AI answers tell your buyers. Fix it. Prove it worked.

**Supported engines:** ChatGPT · Claude · Gemini · Perplexity · Grok · Google AI Overviews · Google AI Mode · Bing AI Mode · Meta AI

[![CI](https://github.com/abhij1306/CiteLadder/actions/workflows/ci.yml/badge.svg)](https://github.com/abhij1306/CiteLadder/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/abhij1306/CiteLadder?style=flat-square)](https://github.com/abhij1306/CiteLadder/releases)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square)](LICENSE)
[![Stars](https://img.shields.io/github/stars/abhij1306/CiteLadder?style=flat-square)](https://github.com/abhij1306/CiteLadder/stargazers)
![Docker Compose](https://img.shields.io/badge/self--host-docker%20compose-2496ED?logo=docker&logoColor=white&style=flat-square)
![MCP server](https://img.shields.io/badge/MCP-server-6E56CF?style=flat-square)

[Why CiteLadder](#why-citeladder) · [Supported AI engines](#supported-ai-engines) · [Features](#features) · [Quick start](#quick-start) · [MCP](#connect-an-ai-assistant-mcp) · [Hosted version](https://citeladder.com) · [Skills](https://github.com/abhij1306/CiteLadder-skills) · [Contributing](CONTRIBUTING.md)

</div>

---

> **Rather not run it yourself?** [CiteLadder Cloud](https://citeladder.com) is the hosted version.

## Why CiteLadder

- **See it.** Which brands AI answers name for your buyers' questions, and which pages they cite.
- **Fix it.** Every finding comes with evidence and a ranked Action.
- **Prove it.** Every prompt is asked several times and compared like for like: real change, not noise.
- **Own it.** Open source and self-hosted. Your data and your keys stay with you.
- **Automate it.** A built-in MCP server lets your own AI assistant read and change your project, with your confirmation.

## Supported AI engines

AI Visibility audits run on nine engines. You bring your own keys, and an engine is available as
soon as one of its providers is connected in *Settings → Providers*.

| Engine | Official API | Through DataForSEO | Through cloro |
| --- | --- | --- | --- |
| **ChatGPT** | OpenAI | ✓ | ✓ |
| **Claude** | Anthropic | – | – |
| **Gemini** | Google | ✓ | ✓ |
| **Perplexity** | – | ✓ | – |
| **Grok** | xAI | – | – |
| **Google AI Overviews** | – | ✓ | ✓ |
| **Google AI Mode** | – | ✓ | ✓ |
| **Bing AI Mode** | – | – | ✓ |
| **Meta AI** | – | – | ✓ |

- **Fewest keys:** one [DataForSEO](https://dataforseo.com) login covers ChatGPT, Gemini, Perplexity,
  Google AI Overviews and Google AI Mode.
- **API or provider:** answers from an official API can differ from what people see in the consumer
  app, so the two are measured as separate engines.
- **Not supported yet:** Microsoft Copilot answers. Visits from Copilot do show up in AI Traffic.

CiteLadder is free to self-host; you pay the providers directly for what your audits use.

## Features

- **AI Visibility:** scheduled audits across [nine AI engines](#supported-ai-engines) and your markets. Visibility, share of voice, citations, competitors, perception and fact checks.
- **Prompts:** buyer questions generated from your site, market and competitors.
- **Site Health:** an AI-aware crawler with scheduled crawls, AEO readiness scores and one-click issue fixes.
- **Issues and Actions:** every problem with its evidence, ranked into a to-do list you can prove out.
- **Agent:** a chat grounded in your data, plus a page workspace that drafts, edits and optimizes content. Connects to Notion, Linear, Jira and Confluence, WordPress.com, Webflow, Slack and Google Drive.
- **Commerce:** your product catalog (Shopify, BigCommerce, Merchant Center feed or CSV), buyer prompts and how AI shopping answers show your products.
- **Search Demand and Performance:** Google Search Console, GA4 and Bing Webmaster in one view.
- **Search Intelligence:** keyword, volume and backlink research via DataForSEO.
- **Rank Tracking:** your Google positions for the keywords you choose, with history.
- **Web Analytics:** traffic sources, top pages, geography and devices from your GA4 data.
- **AI Traffic:** which AI crawlers read your pages and which answers send you visitors.
- **MCP server and Public API:** work with your project from Claude, ChatGPT or your own code.
- **Alerts:** Slack messages when visibility drops, a new competitor appears or a crawl fails.
- **Reports:** an editable project overview with PDF export.

Nothing is published to your site on its own: the Agent changes a connected app only with your approval. No training on your data. Bring your own model keys; everything runs on your machine.

## Quick start

You need [Docker](https://docs.docker.com/get-docker/) with Compose v2.

```bash
git clone https://github.com/abhij1306/CiteLadder.git
cd CiteLadder
docker compose up -d --build
```

Open **http://localhost:8100**. No sign-up, no login.

> CiteLadder has no login and listens on `127.0.0.1` only. Put an authenticating reverse proxy in
> front before exposing it, and treat `MCP_TOKEN` like a password. See [SECURITY.md](SECURITY.md).

1. **Create a project** from your website.
2. **Add a provider key** in *Settings → Providers* to run AI Visibility audits. See
   [which key covers which engine](#supported-ai-engines).
3. **Run Site Health.** No keys needed.

Optional settings (the Agent's LLM, MCP token, Google and Microsoft integrations) live in `.env`;
copy `.env.example` to start. Back up the `citeladder_data` volume together with the database.

**Without Docker:** Node.js 26+, pnpm 12 and PostgreSQL 16.

```bash
pnpm bootstrap && pnpm build
DATABASE_URL=postgresql://user:password@localhost:5432/citeladder pnpm start
```

## Connect an AI assistant (MCP)

Set `MCP_TOKEN` in `.env` to a long random string, run `docker compose up -d`, then:

```bash
claude mcp add --transport http citeladder http://localhost:8100/mcp \
  --header "Authorization: Bearer <MCP_TOKEN>"
```

*Settings → MCP connections* shows the snippet for other clients.

### CiteLadder Cloud plugin

The official [CiteLadder plugin](plugins/citeladder) connects your AI assistant to
[CiteLadder Cloud](https://citeladder.com) at `https://api.citeladder.com/mcp`, with review skills.

- **Claude:** install it from the [Claude directory](https://claude.ai/plugins/id/plugin_01GtWEAPVRKZ4nhVF5K1HJgy).
- **ChatGPT:** install it from the [ChatGPT directory](https://chatgpt.com/plugins/plugin_asdk_app_6b04f8e29ee481919d3827248811c8f4).
- **Claude Code:** run `/plugin marketplace add abhij1306/CiteLadder`, then `/plugin install citeladder@citeladder`.
- **Codex, Cursor, Grok and others:** see [plugins/citeladder](plugins/citeladder#install).

### CiteLadder Skills

[CiteLadder Skills](https://github.com/abhij1306/CiteLadder-skills) is the free, MIT-licensed
plugin with the CiteLadder method as agent skills. It needs no server: it runs on your own
DataForSEO and Firecrawl connections.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

CiteLadder is open source under the [GNU Affero General Public License v3.0](LICENSE)
(`AGPL-3.0-only`). You can use, change and self-host it for free, including commercially. If you offer
a modified version to others over a network, you must make its source available to them.
