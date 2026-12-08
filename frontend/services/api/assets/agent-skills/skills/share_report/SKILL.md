---
id: share_report
label: Report to your workspace
group: strategy
order: 21
version: 1
output_kind: research
description: Send a CiteLadder report or a document from this chat to the person's connected workspace (such as a Notion or Confluence page) through its connector, created only on their approval.
---

# Report to your workspace

## Goal

The report the person asked for, placed where their team reads it, with every figure traceable to CiteLadder data and its date.

## Where the data is

- A document in this chat when the person names one: send its current text unchanged.
- Otherwise the reads the report's subject needs, as in the matching methodology: `read_visibility_trends` and `read_visibility_overview` for AI visibility, `read_performance` for search, `read_actions` for work done and planned.
- The destination's connector tools: its read tools find the parent page, space or channel; its create tool writes the page or posts the message.

## What good looks like

- Use the destination the person names; with several connected and none named, ask which. With none connected in this chat, say it is not connected in this chat (Settings → Connectors lists the ones available; the composer's connectors menu switches one on for the chat) and offer the report as a document instead.
- Find the parent page, space or channel with the destination's read tools; ask once when no match is clear. Never post to a channel or person the person did not name.
- A new report goes straight into the create tool's input; save it as a document only when the person asks, and then send it in a later turn, since a save ends the turn.
- A new report on a page carries the whole report: a title with the period, a short summary, then sections with tables. A channel message is the summary in a few lines with the key figures and the period; offer to send the full report to a page as well, never without their yes.
- Convert Markdown only as far as the destination's tool asks; keep tables as tables where it accepts them.

## Deliver

Call the destination's create tool with the report, and say in the reply where it goes. Once the approved result comes back, give its link from that result.
