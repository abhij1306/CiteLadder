import { policy } from '../config.ts';
import { pageIdentity } from '../source-pages/identity.ts';
import { scalarText } from '../text-order.ts';
import { answerLinks } from './answer-links.ts';
import { domainMatches, isGroundingRedirect, isSearchResultsPage } from './domains.ts';

type JsonObject = Record<string, unknown>;

const CITATION_ORIGIN = { provider: 'provider', inline: 'inline_link' } as const;

const linkUrl = (raw: string) => {
  const text = /^www\./iu.test(raw) ? `https://${raw}` : raw;
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  return ['http:', 'https:'].includes(url.protocol) ? url : null;
};

const skipped = (url: URL) =>
  isGroundingRedirect(url.href) ||
  isSearchResultsPage(url.href) ||
  policy.audits.analysis.inline_link_skip_hosts.some((host) => domainMatches(url.hostname, host));

const identity = (url: string) => pageIdentity(url)?.url ?? url.trim();

export function withInlineLinks(citations: readonly JsonObject[], answer: string): JsonObject[] {
  const seen = new Set(
    citations.flatMap((citation) =>
      [citation.url, citation.resolved_url].map(scalarText).filter(Boolean).map(identity),
    ),
  );
  const inline: JsonObject[] = [];
  for (const link of answerLinks(answer)) {
    if (link.kind !== 'markdown' && link.kind !== 'bare') continue;
    const url = linkUrl(link.url);
    if (!url || skipped(url)) continue;
    const key = identity(url.href);
    if (seen.has(key)) continue;
    seen.add(key);
    inline.push({ url: url.href, title: link.label, citation_origin: CITATION_ORIGIN.inline });
  }
  return [...citations, ...inline];
}

export const citationOrigin = (citation: JsonObject) =>
  citation.citation_origin === CITATION_ORIGIN.inline
    ? CITATION_ORIGIN.inline
    : CITATION_ORIGIN.provider;
