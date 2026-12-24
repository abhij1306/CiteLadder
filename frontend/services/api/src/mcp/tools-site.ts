import { z } from 'zod';
import { policy } from '../config.ts';
import { PAGE_STATUS_FILTERS } from '../site-health/reads/page-rows.ts';
import { mcpPolicy } from './config.ts';
import { crawlability, pageText, siteLinks, sitePages, siteSnapshot } from './evidence-site.ts';
import { crawlSchedule, linkAnalyses, siteIssueGroups } from './evidence-site-controls.ts';
import {
  aeoReadinessView,
  architectureView,
  pageIssueHistory,
  robotsHistoryView,
  siteChangeList,
  siteChanges,
} from './views-site.ts';
import {
  optional,
  uuid,
  page,
  snapshot_id,
  crawl_id,
  project,
  projectTool,
} from './tool-definitions.ts';

export const siteTools = {
  read_site_health: projectTool({
    title: 'Read Site Health',
    description: `Read the Site Health summary of the latest crawl or a chosen snapshot: the web fundamentals and AI-readiness scores, pages analyzed and the top ${policy.site_health.reads.snapshot_top_issues} issues. Use read_site_pages with a rule_id for the affected pages.`,
    notes: [
      'This tool never starts a crawl.',
      'In view aeo_readiness, page_kinds covers every scored page of the crawl: use it to say how widespread a gap is.',
    ],
    schema: z.strictObject({
      ...project,
      snapshot_id,
      view: z
        .enum([
          'summary',
          'issues',
          'schedule',
          'changes',
          'change_list',
          'aeo_readiness',
          'architecture',
        ])
        .default('summary')
        .describe(
          'summary (the default); issues lists every issue group of the crawl with its group_id, paged; schedule is the recurring crawl; changes summarizes what changed between the last two crawls and change_list lists each change; aeo_readiness breaks the AI-readiness (AEO) score down per page type, dimension and check; architecture is page types, orphans and the page tree.',
        ),
      ...page,
    }),
    read: (read, args) => {
      switch (args.view) {
        case 'issues':
          return siteIssueGroups(read, args);
        case 'schedule':
          return crawlSchedule(read);
        case 'changes':
          return siteChanges(read);
        case 'change_list':
          return siteChangeList(read, args);
        case 'aeo_readiness':
          return aeoReadinessView(read, args);
        case 'architecture':
          return architectureView(read, args);
        case 'summary':
          return siteSnapshot(read, args);
        default:
          return args.view satisfies never;
      }
    },
  }),
  read_site_pages: projectTool({
    title: 'Read site pages',
    description:
      "List the pages of a crawl with their type, status, scores and issues. Pass url to find a page, or rule_id to list the pages an issue affects with what the check found on each. This is metadata: use read_page_text for a page's words.",
    notes: [
      'A page of this list is not a sample of the site: for the weakest pages use sort aeo_readiness, for site-wide scores read_site_health view aeo_readiness.',
      'With rule_id, rule_evidence is what that check found on that page; a site-level architecture issue is recorded once on the home page, and its rule_evidence names the affected pages.',
      'reference_snippet, when the crawl kept one, is redacted markup of the failing element from one affected page (text and attribute values replaced by [text] and [redacted]), to write an exact fix.',
    ],
    schema: z.strictObject({
      ...project,
      crawl_id,
      url: optional(
        z
          .string()
          .trim()
          .min(1)
          .max(2048)
          .describe(
            'A page address or part of one, such as https://example.com/pricing or /pricing; keeps pages whose URL contains it, ignoring scheme, www and a trailing slash.',
          ),
      ),
      rule_id: optional(
        z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe('A Site Health rule_id; returns only the pages with a current issue of it.'),
      ),
      page_kind: optional(
        z
          .enum(policy.site_health.page_analysis.classification.page_kinds)
          .describe('Keep only pages of this type.'),
      ),
      status: optional(z.enum(PAGE_STATUS_FILTERS).describe('Keep only pages in this state.')),
      sort: z
        .enum(['url', 'aeo_readiness'])
        .default('url')
        .describe('url (the default), or aeo_readiness for the lowest AEO score first.'),
      view: z
        .enum(['pages', 'issue_history'])
        .default('pages')
        .describe(
          'pages (the default); issue_history with site_url_id lists the issues that page has resolved.',
        ),
      site_url_id: optional(uuid.describe('With view issue_history: a page id from this tool.')),
      ...page,
    }),
    read: (read, args) =>
      args.view === 'issue_history' ? pageIssueHistory(read, args) : sitePages(read, args),
  }),
  read_page_text: projectTool({
    title: 'Read page text',
    description:
      "Read the words of one crawled page of the project's site, by URL or site_url_id: its title, meta description, headings and visible body text. Use it to quote, review or rewrite what a page says. It never fetches the live page.",
    notes: [
      `At most ${mcpPolicy.page_text_max_chars} characters are returned; text_chars_omitted counts any body text left out.`,
      'The copy is as of fetched_at, from the latest crawl or crawl_id.',
    ],
    schema: z.strictObject({
      ...project,
      crawl_id,
      url: optional(
        z
          .string()
          .trim()
          .min(1)
          .max(2048)
          .describe(
            'The page address, such as https://example.com/pricing; scheme, www and a trailing slash are ignored.',
          ),
      ),
      site_url_id: optional(
        uuid.describe('A page id (site_url_id) from read_site_pages; pass this or url.'),
      ),
    }),
    read: pageText,
  }),
  read_site_links: projectTool({
    title: 'Read internal links',
    description:
      'Read the internal links of crawled pages: inbound and outbound counts, sample linking and linked pages with anchors, and anchor diagnostics. For site-wide orphans and the page tree use read_site_health; for page scores, read_site_pages.',
    notes: [
      'missing_site_url_ids lists the requested pages without link metrics in this crawl, for example a page that was not analyzed.',
      'With site_url_ids, neighbor samples are smaller and anchor diagnostics are counted by kind.',
    ],
    schema: z.strictObject({
      ...project,
      crawl_id,
      site_url_ids: optional(
        z
          .array(uuid)
          .min(1)
          .max(mcpPolicy.max_link_pages)
          .describe(
            'Page ids (site_url_id) from read_site_pages; omit to page through every page.',
          ),
      ),
      view: z
        .enum(['pages', 'analyses'])
        .default('pages')
        .describe(
          'pages (the default); analyses lists the internal-link analyses with their ids and state, latest first.',
        ),
      ...page,
    }),
    read: (read, args) => (args.view === 'analyses' ? linkAnalyses(read) : siteLinks(read, args)),
  }),
  read_ai_crawlability: projectTool({
    title: 'Read AI crawler access',
    description:
      "Read whether the site's robots.txt lets each AI crawler in, for the latest or a chosen crawl: the matching rule, root access and blocked sample URLs per crawler. This is permission, not visits: use read_crawl_logs for crawlers that actually came.",
    schema: z.strictObject({
      ...project,
      crawl_id,
      view: z
        .enum(['current', 'history'])
        .default('current')
        .describe(
          'current (the default); history lists robots.txt as each crawl saw it, newest first.',
        ),
      ...page,
    }),
    read: (read, args) =>
      args.view === 'history' ? robotsHistoryView(read, args) : crawlability(read, args),
  }),
};
