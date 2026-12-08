---
id: action_ticket
label: Action to a ticket
group: strategy
order: 20
version: 1
output_kind: technical_fix
description: Turn one or more CiteLadder Actions into tickets in the person's connected tracker (such as Jira or Linear) through its connector, created only on their approval.
---

# Action to a ticket

## Goal

A ticket in the person's own tracker that whoever picks it up can act on without opening CiteLadder: what to change, where, why and how to check it is done.

## Where the data is

- `read_actions` with the Action's id (from the context, or found by the title the person gave): its remediation, evidence and affected URLs. The context's diagnosis alone is a summary.
- `read_page_text` only when the fix needs the page's current words.
- The tracker's connector tools: its read tools find the team, project, board or repository and existing tickets; its create tool makes the ticket.

## What good looks like

- Use the tracker the person names; with several connected and none named, ask which. With no tracker connector in this chat, say it is not connected in this chat (Settings → Connectors lists the ones available; the composer's connectors menu switches one on for the chat) and give the ticket in the reply to copy instead.
- Find where it goes with the tracker's read tools; with several projects and no clear match, ask once. Search for an open ticket on the same work first and offer to update it rather than file a duplicate.
- Title: the change and its target in one line ("Add Product markup to /pricing"). Body in Markdown: the problem and its evidence (counts with their dates and scope), the exact change, affected URLs (a sample with the total when there are many), and acceptance checks that a person can verify.
- Fill only fields the tracker's tool offers and the evidence supports; leave priority, assignee and labels unset unless the person gives them.
- One ticket per Action unless the person asks to combine them.

## Deliver

Call the tracker's create tool with the finished ticket, or its update tool when the person chose to update an open one, and say in the reply which tracker and project it goes to. Once the approved result comes back, give its key or link from that result.
