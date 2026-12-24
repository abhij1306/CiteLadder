import {
  attribute,
  elements,
  hasAttribute,
  parentElement,
  type HtmlElement,
} from '../../web-evidence/html.ts';
import { stripTrailing } from '../../text-order.ts';
import {
  anchorsIn,
  inherited,
  nearest,
  ownAttributes,
  readText,
  spacedText,
} from './document-index.ts';
import { analysisPolicy, limits, regionPolicy, squash } from './policy.ts';
import { outsideContainers, regionNodeIsVisible, type PageScope } from './regions.ts';
import type { SchemaBlock } from './structured-data.ts';

const a = analysisPolicy.facts.authorship;
const BYLINE = new RegExp(a.byline_pattern);
const AUTHOR_NAME = new RegExp(a.visible_author_name_pattern);
const DATE = new RegExp(a.date_pattern, 'i');
const PUBLISHER = new RegExp(a.visible_publisher_pattern);
const ATTRIBUTION_PREFIX = new RegExp(a.profile_link_attribution_prefix_pattern);
const AUTHOR_TOKENS = new Set(a.visible_author_node_tokens);
const DATE_TOKENS = new Set(a.visible_date_node_tokens);
const HEADING_EXCLUSIONS = new Set(a.visible_author_heading_exclusions);
const ROLE_LABELS = new Set(a.visible_author_role_labels);

function visibleByline(text: string, leading = false) {
  const match = BYLINE.exec(text);
  if (!match || (leading && text.slice(0, match.index).trim())) return '';
  return match[0].trim();
}
const visibleDate = (text: string) => DATE.exec(text)?.[0].trim() ?? '';
function visibleAuthorName(text: string) {
  const candidate = squash(text);
  return AUTHOR_NAME.test(candidate) && !ROLE_LABELS.has(candidate.toLowerCase()) ? candidate : '';
}

const attributeTokens = ownAttributes(
  (node) =>
    new Set(
      ['class', 'id', 'itemprop', 'rel']
        .map((name) => attribute(node, name))
        .join(' ')
        .replaceAll(/([a-z0-9])([A-Z])/gu, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/u)
        .filter(Boolean),
    ),
);
const withoutAttribution = (value: string) =>
  value.replace(ATTRIBUTION_PREFIX, '').replace(/^the\s+/iu, '');

const isLink = (node: HtmlElement) => node.tagName === 'a' && hasAttribute(node, 'href');
const enclosingLink = nearest(isLink);

function* profileLinks(node: HtmlElement): Generator<HtmlElement> {
  if (node.tagName === 'a') {
    yield node;
    return;
  }
  const enclosing = enclosingLink(node);
  if (enclosing) yield enclosing;
  for (const item of anchorsIn(node)) if (isLink(item)) yield item;
}

function profileUrl(node: HtmlElement, author: string) {
  const expected = withoutAttribution(squash(author.toLowerCase()));
  for (const link of profileLinks(node)) {
    const href = attribute(link, 'href');
    const named = withoutAttribution(readText(link, spacedText(link)).toLowerCase());
    if (href && named && named === expected) return href.trim().slice(0, limits.url_chars);
  }
  return '';
}

const hasAuthorToken = (tokens: Set<string>) =>
  [...tokens].some((token) => AUTHOR_TOKENS.has(token));

const inAuthorContainer = inherited((node) => hasAuthorToken(attributeTokens(node)));
function insideAuthorContainer(node: HtmlElement) {
  const parent = parentElement(node);
  return parent !== null && inAuthorContainer(parent);
}

function leadingLinkedName(node: HtmlElement, name: string) {
  for (const link of anchorsIn(node)) {
    const linked = visibleAuthorName(readText(link, spacedText(link)));
    if (linked && hasAttribute(link, 'href') && name.startsWith(`${linked} `)) return linked;
  }
  return name;
}

function authorCandidate(node: HtmlElement, text: string, authorTokens: boolean) {
  const byline = visibleByline(text);
  if (byline) return byline;
  if (authorTokens) {
    const name = visibleAuthorName(text);
    return name ? leadingLinkedName(node, name) : '';
  }
  if (
    ['h2', 'h3'].includes(node.tagName) &&
    !HEADING_EXCLUSIONS.has(text.toLowerCase()) &&
    insideAuthorContainer(node)
  )
    return visibleAuthorName(text);
  return '';
}

function observedAuthor(node: HtmlElement, tokens: Set<string>) {
  let author = '';
  if (['p', 'small', 'span'].includes(node.tagName)) {
    const text = readText(node, spacedText(node));
    author =
      stripTrailing((PUBLISHER.exec(text)?.[1] ?? '').trim(), '.,;:') || visibleByline(text, true);
  }
  const authorTokens = hasAuthorToken(tokens);
  if (!author && (authorTokens || ['h1', 'h2', 'h3'].includes(node.tagName)))
    author = authorCandidate(node, readText(node, spacedText(node)), authorTokens);
  return author;
}

function visibleValues(page: PageScope) {
  const found = { author: '', profile: '', published: '' };
  let scanned = 0;
  for (const node of elements(page.region)) {
    if (++scanned > regionPolicy.max_containers_scanned) break;
    if (!regionNodeIsVisible(node) || !outsideContainers(node, page.cards)) continue;
    const tokens = attributeTokens(node);
    const author = found.author ? '' : observedAuthor(node, tokens);
    if (author) {
      found.author = author;
      found.profile = profileUrl(node, author);
    }
    if (
      !found.published &&
      (node.tagName === 'time' || [...tokens].some((t) => DATE_TOKENS.has(t)))
    )
      found.published = visibleDate(readText(node, spacedText(node)));
    if (found.author && found.published) break;
  }
  return found;
}

const firstDeclaredTime = (page: PageScope) =>
  [...elements(page.region, 'time')]
    .filter((node) => regionNodeIsVisible(node) && outsideContainers(node, page.cards))
    .map((node) => attribute(node, 'datetime').trim())
    .find(Boolean) ?? '';

function declaredAuthor(structured: string, meta: string, article: string): [string, string] {
  for (const [value, source] of [
    [structured, 'structured_data'],
    [meta, 'meta_author'],
    [article, 'article_meta'],
  ] as const)
    if (value.trim()) return [value.trim(), source];
  return ['', ''];
}

export function authorshipFacts(
  page: PageScope,
  blocks: SchemaBlock[],
  articleMeta: Record<string, string>,
  metaAuthor: string,
  metaModified: string,
) {
  const structured = { author: '', published: '', modified: '' };
  for (const block of blocks) {
    structured.author ||= block.author.trim();
    structured.published ||= block.date_published.trim();
    structured.modified ||= block.date_modified.trim();
  }
  const visible = visibleValues(page);
  const [declared, source] = declaredAuthor(
    structured.author,
    metaAuthor,
    articleMeta['article:author'] ?? '',
  );
  const published =
    structured.published ||
    (articleMeta['article:published_time'] ?? '').trim() ||
    firstDeclaredTime(page) ||
    visible.published;
  const modified = structured.modified || metaModified.trim();
  return {
    author: (declared || visible.author).slice(0, limits.author_chars),
    dates: {
      published: published.slice(0, limits.date_chars),
      modified: modified.slice(0, limits.date_chars),
    },
    authorship: {
      visible_byline: visible.author.slice(0, limits.author_chars),
      visible_profile_url: visible.profile,
      visible_date: visible.published.slice(0, limits.date_chars),
      declared_author: declared.slice(0, limits.author_chars),
      declared_author_source: source,
    },
  };
}
