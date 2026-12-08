---
id: cms_draft
label: Draft in your CMS
group: content
order: 22
version: 1
output_kind: content
description: Put a content brief or a draft from this chat into the person's connected CMS (such as WordPress.com or Webflow) as an unpublished draft through its connector, created only on their approval.
---

# Draft in your CMS

## Goal

An unpublished draft in the person's own CMS that holds the piece exactly as reviewed here, ready for their editor to finish and publish.

## Where the data is

- The content document in this chat the person names, or the only one; with several and none named, ask which. Send its current text.
- With only a brief or nothing written yet, write the piece first: load `content_create`, save it as a document and reply so the person can review it; a save ends the turn, so send it when they ask.
- The CMS's connector tools: its read tools list the sites, collections and their fields; its create tool makes the post or item.

## What good looks like

- Use the CMS the person names; with several connected and none named, ask which. With none connected in this chat, say it is not connected in this chat (Settings → Connectors lists the ones available; the composer's connectors menu switches one on for the chat) and keep the document here.
- Find the site with the CMS's read tools and ask once when the person has several. In a CMS with collections, use the collection the person names, otherwise the blog or articles one, and map title, slug, body and SEO fields to the fields it lists; never invent a field.
- Always a draft: set the draft or unpublished status the tool offers, and never call a publish tool or schedule a post. If the tool cannot create a draft, say so and stop.
- The body is the document's copy only; editorial notes stay out. Title, slug and meta description come from the document.
- Convert Markdown to the HTML or rich text the tool asks for, keeping headings, lists, tables and links.

## Deliver

Call the CMS's create tool with the draft, and say in the reply which site it goes to. Once the approved result comes back, give the draft's edit link or id from that result.
