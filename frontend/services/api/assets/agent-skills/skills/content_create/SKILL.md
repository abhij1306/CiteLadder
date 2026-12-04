---
id: content_create
label: Create content
group: content
order: 10
version: 7
output_kind: content
description: Write or refresh complete articles, buyer guides, homepages, landing pages, YouTube scripts and community/social drafts using CiteLadder business and search evidence. Use for actual content delivery, not generic recommendations.
---

# Create or refresh content

## Goal

The complete piece the person asked for, in the chosen format, grounded in the business's real facts and the buyer questions CiteLadder has measured. You write it; the reads supply facts and demand.

## Where the data is

- `get_project_business_context` with `sections: ["profile"]`: audience, offers, proof and voice.
- `read_page_text`: the current words of the target page or a related one.
- `read_query_evidence` (for the window `read_demand` returns) and `read_prompt_portfolio`: the searches and buyer questions the piece should answer.

## What good looks like

- If the target page's crawled text is empty, or it fails the check for content in the server HTML, crawlers cannot read it: the first recommendation is to make its text readable without JavaScript. Draft copy for it only when the person asks.
- Refresh, expand or merge before creating a near-duplicate. A refresh makes the smallest edits that close the gaps; a sentence that is correct and reads well stays.
- On policy, legal, terms and pricing pages, add rather than rewrite unless the person asks for a rewrite.
- Restating what a page already says is not an improvement; say what each change adds.
- Give the reader something beyond a generic summary: a hard decision explained, real data, a worked example, usable steps.
- An article, guide or web page that answers a search or buyer question takes one main question from the reads. Its first 40 to 60 words answer it as a statement someone could quote.
- Headings are the follow-up questions, worded the way those searches and prompts word them. Tables for comparable facts, steps for processes, FAQs only for questions the reads show; no word counts or keyword density.
- Its title holds the main question or a close match in about 60 characters; its meta description answers it in about 155.
- Link to the project's own pages a read returned, where they help the reader.
- A fact the data does not supply is listed once in the editorial notes, never left as a placeholder in the copy.
- Internal analytics guide the topic but stay out of the published copy.

## Deliver

One document: title, proposed URL, meta title and description, the complete copy with links and call to action, then short editorial notes (intent, the existing-page decision, missing facts, how to measure). Use Comparison content for named competitor comparisons.
