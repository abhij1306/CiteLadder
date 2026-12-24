import {
  ancestors,
  attribute,
  childElements,
  documentBaseUrl,
  elements,
  hasAttribute,
  isElement,
  parentElement,
  textNodes,
  type HtmlElement,
  type HtmlNode,
  type HtmlText,
} from '../../web-evidence/html.ts';
import { onlyOf } from '../../lists.ts';
import { compareText, indexOfLinear } from '../../text-order.ts';
import { regionPolicy as r, limits, squash } from './policy.ts';
import { comparableUrl } from './indexing.ts';
import {
  areAdjacent,
  chunksOutside,
  contains,
  elementDepth,
  elementPositions,
  firstBelow,
  firstWithin,
  inherited,
  passageText,
  passages,
  readText,
  lastBefore,
  nearest,
  ownAttributes,
  perElement,
  spend,
  squashedText,
  type Positions,
} from './document-index.ts';

const EXCLUDED_TAGS = new Set(r.excluded_tags);
const NON_RENDERED_TAGS = new Set(r.non_rendered_tags);
const EXCLUDED_ROLES = new Set(r.excluded_roles);
const HIDDEN_ARIA = new Set(r.hidden_aria_values);
const RICH_TEXT_TAGS = new Set(r.rich_text_container_tags);
const RICH_TEXT_TOKENS = new Set(r.rich_text_container_tokens);
const CARD_ITEM_EXCLUDED_TAGS = new Set(r.card_item_excluded_tags);
const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const REGION_BY_TAG: Record<string, string> = {
  nav: 'nav',
  header: 'header',
  footer: 'footer',
  aside: 'aside',
  main: 'main',
  article: 'main',
};
const REGION_BY_ROLE: Record<string, string> = {
  navigation: 'nav',
  banner: 'header',
  contentinfo: 'footer',
  complementary: 'aside',
  main: 'main',
};
const PAIR_WORK = 64;
export const CHROME_REGIONS = new Set(['nav', 'header', 'footer', 'aside']);

export const role = ownAttributes((node) => attribute(node, 'role').trim().toLowerCase());
const isHidden = ownAttributes(
  (node) =>
    r.hidden_attribute_names.some((name) => hasAttribute(node, name)) ||
    HIDDEN_ARIA.has(attribute(node, 'aria-hidden').trim().toLowerCase()),
);
const isMainLandmark = (node: HtmlElement) =>
  node.tagName === 'main' || node.tagName === 'article' || role(node) === 'main';

function headerIsPageOwned(node: HtmlElement) {
  let depth = 0;
  for (const ancestor of ancestors(node)) {
    if (++depth > r.max_ancestor_depth) return false;
    if (isMainLandmark(ancestor)) return true;
  }
  return false;
}
const excludedSelf = ownAttributes(
  (node) =>
    EXCLUDED_TAGS.has(node.tagName) ||
    EXCLUDED_ROLES.has(role(node)) ||
    isHidden(node) ||
    (node.tagName === 'header' && !headerIsPageOwned(node)),
);

const insideExcluded = inherited(excludedSelf);

export const regionNodeIsVisible = (node: HtmlElement) =>
  !insideExcluded(node) && elementDepth(node) <= r.max_ancestor_depth;

function perSet<T extends object>(read: (containers: ReadonlySet<HtmlElement>) => T) {
  const known = new WeakMap<ReadonlySet<HtmlElement>, T>();
  return (containers: ReadonlySet<HtmlElement>) => {
    const value = known.get(containers) ?? read(containers);
    known.set(containers, value);
    return value;
  };
}
function inReach(test: (node: HtmlElement) => boolean) {
  const closest = nearest(test);
  return (node: HtmlElement, depth = r.max_ancestor_depth) => {
    const found = closest(node);
    return found && contains(found, node, depth) ? found : null;
  };
}
const unrendered = inReach((node) => NON_RENDERED_TAGS.has(node.tagName) || isHidden(node));
export const nodeIsRendered = (node: HtmlElement) => !unrendered(node);

function textIsVisible(text: HtmlText) {
  const parent = parentElement(text);
  return !parent || !insideExcluded(parent);
}
export function* visibleTextNodes(node: HtmlNode): Generator<HtmlText> {
  for (const text of textNodes(node)) if (textIsVisible(text)) yield text;
}
export const visiblePassages = passages(textIsVisible);

const NO_CONTAINERS: ReadonlySet<HtmlElement> = new Set();
const readersFor = perSet((containers) => {
  const reach = inReach((item) => containers.has(item));
  const enclosing = (node: HtmlNode) => {
    if (isElement(node)) return reach(node);
    const parent = parentElement(node);
    return parent && reach(parent, r.max_ancestor_depth - 1);
  };
  return { enclosing, passages: passages((text) => textIsVisible(text) && !enclosing(text)) };
});
export const enclosingContainer = (node: HtmlNode, containers: ReadonlySet<HtmlElement>) =>
  containers.size ? readersFor(containers).enclosing(node) : null;
export const outsideContainers = (node: HtmlNode, containers: ReadonlySet<HtmlElement>) =>
  !enclosingContainer(node, containers);

export function regionText(node: HtmlNode, excluded = NO_CONTAINERS) {
  const source = excluded.size ? readersFor(excluded).passages : visiblePassages;
  return readText(node, passageText(node, source, r.max_text_chars));
}

export function regionTextOutside(node: HtmlElement, skipped: Positions) {
  const collected: string[] = [];
  let size = 0;
  for (const chunk of chunksOutside(node, visiblePassages, skipped)) {
    collected.push(chunk);
    size += chunk.length + 1;
    if (size >= r.max_text_chars) break;
  }
  return collected.join(' ');
}

export const isCompleteText = (text: string) => text.length + 1 < r.max_text_chars;

type PrimaryRegion = { node: HtmlNode; source: string };

function candidateRank(node: HtmlElement, source: string) {
  let headings = 0;
  let seen = 0;
  for (const heading of elements(node)) {
    if (heading === node || !HEADINGS.has(heading.tagName)) continue;
    if (++seen > r.max_primary_candidates) break;
    if (regionNodeIsVisible(heading)) headings++;
  }
  let chars = 0;
  for (const part of visibleTextNodes(node)) {
    chars += part.value.trim().length;
    if (chars >= r.primary_rank_text_chars) {
      chars = r.primary_rank_text_chars;
      break;
    }
  }
  return [Number(headings > 0), headings, chars, Number(source === 'main')];
}
const rankAbove = (left: number[], right: number[]) => {
  for (let index = 0; index < left.length; index++)
    if (left[index] !== right[index]) return left[index]! > right[index]!;
  return false;
};

function primaryRegion(root: HtmlNode): PrimaryRegion {
  const eligible: { node: HtmlElement; source: string }[] = [];
  for (const node of elements(root)) {
    if (!isMainLandmark(node) || !regionNodeIsVisible(node)) continue;
    eligible.push({
      node,
      source: node.tagName === 'article' && role(node) !== 'main' ? 'article' : 'main',
    });
    if (eligible.length >= r.max_primary_candidates) break;
  }
  const only = onlyOf(eligible);
  if (only) return only;
  let best: { node: HtmlElement; source: string; rank: number[] } | undefined;
  for (const candidate of eligible) {
    const rank = candidateRank(candidate.node, candidate.source);
    if (!best || rankAbove(rank, best.rank)) best = { ...candidate, rank };
  }
  if (best) return { node: best.node, source: best.source };
  const body = elements(root, 'body').next().value;
  return body ? { node: body, source: 'body_minus_chrome' } : { node: root, source: 'root' };
}

function ownRegion(node: HtmlElement) {
  const byRole = REGION_BY_ROLE[role(node)];
  if (byRole) return byRole;
  if (node.tagName === 'header' && headerIsPageOwned(node)) return 'main';
  return REGION_BY_TAG[node.tagName];
}
const regionElement = inReach((node) => ownRegion(node) !== undefined);
export function elementRegion(node: HtmlElement): string {
  const region = regionElement(node);
  return (region && ownRegion(region)) ?? 'other';
}

const identityTokens = (node: HtmlElement, names: readonly string[]) =>
  new Set(
    names
      .map((name) => attribute(node, name))
      .join(' ')
      .toLowerCase()
      .replaceAll('_', '-')
      .split(/\s+/u)
      .filter(Boolean),
  );
export const hasRichTextToken = (node: HtmlElement) =>
  [...identityTokens(node, ['id', 'class', 'data-testid'])].some((token) =>
    RICH_TEXT_TOKENS.has(token),
  );

type CardShapes = Map<string, { tags: readonly string[]; count: number }>;
const shapeKey = (tags: readonly string[]) => tags.join(' ');

function* nestedShapes(tags: readonly string[]): Generator<string> {
  for (let kept = 2 ** tags.length - 2; kept >= 0; kept--)
    yield shapeKey(tags.filter((_tag, index) => (kept >> index) & 1));
}

function hasRepeatedShape(shapes: CardShapes) {
  const alike = new Map([...shapes].map(([key, { count }]) => [key, count]));
  const add = (key: string, count: number) => {
    const total = (alike.get(key) ?? 0) + count;
    alike.set(key, total);
    return total >= r.list_min_items;
  };
  for (const [key, { tags, count }] of shapes) {
    if (count >= r.list_min_items) return true;
    for (const nested of nestedShapes(tags)) {
      const other = shapes.get(nested);
      if (other && (add(key, other.count) || add(nested, count))) return true;
    }
  }
  return false;
}

const links = elementPositions((node) => node.tagName === 'a');
const visibleTitles = elementPositions(
  (node) => node.tagName === 'h1' && regionNodeIsVisible(node),
);
const visibleHeadings = elementPositions(
  (node) => HEADINGS.has(node.tagName) && regionNodeIsVisible(node),
);

function isCardList(candidate: HtmlElement) {
  if (RICH_TEXT_TAGS.has(candidate.tagName)) return false;
  if (firstWithin(candidate, visibleTitles)) return false;
  const byTag = new Map<string, CardShapes>();
  for (const child of childElements(candidate)) {
    if (CARD_ITEM_EXCLUDED_TAGS.has(child.tagName) || !firstWithin(child, links)) continue;
    const children = childElements(child).slice(0, r.shape_max_children);
    const tags = [...new Set(children.map((item) => item.tagName))].sort(compareText);
    const shapes: CardShapes = byTag.get(child.tagName) ?? new Map();
    const count = (shapes.get(shapeKey(tags))?.count ?? 0) + 1;
    shapes.set(shapeKey(tags), { tags, count });
    byTag.set(child.tagName, shapes);
  }
  return [...byTag.values()].some(hasRepeatedShape);
}

type DocumentUrls = { finalUrl: string; baseUrl: string };

function headingNamesAnotherDocument(heading: HtmlElement, { finalUrl, baseUrl }: DocumentUrls) {
  const headingText = squashedText(heading);
  if (!headingText) return false;
  for (const anchor of elements(heading, 'a')) {
    if (squashedText(anchor) !== headingText) continue;
    try {
      const target = new URL(attribute(anchor, 'href'), baseUrl);
      if (
        ['http:', 'https:'].includes(target.protocol) &&
        comparableUrl(target.href) !== comparableUrl(finalUrl)
      )
        return true;
    } catch {}
  }
  return false;
}

function linkedArticleExcerpt(node: HtmlElement, namesAnother: (heading: HtmlElement) => boolean) {
  if (node.tagName !== 'article') return false;
  const heading = firstWithin(node, visibleHeadings, r.max_containers_scanned);
  if (!heading || heading.tagName === 'h1') return false;
  return namesAnother(heading);
}

const isRecommendation = (node: HtmlElement) => {
  const identity = squash(
    ['id', 'class', 'aria-label', 'data-testid']
      .map((name) => attribute(node, name))
      .join(' ')
      .toLowerCase(),
  ).replaceAll(' ', '-');
  return r.content_recommendation_tokens.some((token) => identity.includes(token));
};

function cardListContainers(region: HtmlNode, urls: DocumentUrls): HtmlElement[] {
  const containers: HtmlElement[] = [];
  const excerpts: HtmlElement[] = [];
  const namesAnother = perElement((heading) => headingNamesAnotherDocument(heading, urls));
  let scanned = 0;
  for (const candidate of elements(region)) {
    if (++scanned > r.max_containers_scanned) break;
    if (candidate === region) continue;
    if (linkedArticleExcerpt(candidate, namesAnother)) excerpts.push(candidate);
    if (isCardList(candidate) || isRecommendation(candidate)) containers.push(candidate);
  }
  const wrappers = new Set<HtmlElement>();
  for (const container of containers) {
    let depth = 0;
    for (const ancestor of ancestors(container)) {
      if (++depth > r.max_ancestor_depth || ancestor === region) break;
      wrappers.add(ancestor);
    }
  }
  return [
    ...containers.filter((container) => !wrappers.has(container) || isRecommendation(container)),
    ...excerpts,
  ];
}

export type PageScope = {
  root: HtmlNode;
  region: HtmlNode;
  source: string;
  finalUrl: string;
  baseUrl: string;
  cards: ReadonlySet<HtmlElement>;
};
export function pageScope(root: HtmlNode, finalUrl: string): PageScope {
  const { node, source } = primaryRegion(root);
  const declaredBase = documentBaseUrl(root, finalUrl);
  const baseUrl = declaredBase.length > limits.url_chars ? finalUrl : declaredBase;
  return {
    root,
    region: node,
    source,
    finalUrl,
    baseUrl,
    cards: new Set(cardListContainers(node, { finalUrl, baseUrl })),
  };
}

const LABEL_HEADINGS = new Set(['h1', 'h2', 'h3']);
const labelHeadings = elementPositions(
  (node) => LABEL_HEADINGS.has(node.tagName) && squashedText(node) !== '',
);
const childHeadings = perElement((parent) =>
  childElements(parent).filter((node) => LABEL_HEADINGS.has(node.tagName)),
);

const containerLabel = perElement((container) => {
  const explicit = squash(attribute(container, 'aria-label'));
  if (explicit) return explicit;
  const inner = firstBelow(container, labelHeadings);
  if (inner) return squashedText(inner);
  const parent = parentElement(container);
  const before = parent && lastBefore(childHeadings(parent), container);
  return before ? squashedText(before) : '';
});

export function containerName(container: HtmlElement) {
  return {
    tag: container.tagName.slice(0, 32),
    label: containerLabel(container).slice(0, limits.heading_chars),
  };
}

const attributeText = (node: HtmlElement, names: readonly string[]) =>
  names.map((name) => attribute(node, name)).join(' ');
const ownId = ownAttributes((node) => attribute(node, 'id').trim());
const targetedIds = perElement(
  (node) =>
    new Set(
      attributeText(node, ['aria-controls', 'aria-owns', 'for', 'href'])
        .split(/\s+/u)
        .map((token) => token.replace(/^#+/u, '')),
    ),
);
const describedByIds = perElement(
  (node) => new Set(attributeText(node, ['aria-labelledby', 'aria-describedby']).split(/\s+/u)),
);
const ownLabel = perElement((node) =>
  attributeText(node, ['aria-label', 'title', 'name']).toLowerCase(),
);
const loweredContainerLabel = perElement((node) => containerLabel(node).toLowerCase());

function targetsContainer(node: HtmlElement, container: HtmlElement) {
  const id = ownId(container);
  return id !== '' && targetedIds(node).has(id);
}
function labelsContainer(node: HtmlElement, container: HtmlElement) {
  const id = ownId(node);
  if (id && describedByIds(container).has(id)) return true;
  const label = loweredContainerLabel(container);
  spend(node, ownLabel(node).length + label.length);
  return label.length >= 3 && indexOfLinear(ownLabel(node), label, 0) >= 0;
}
const nearAncestors = (node: HtmlElement) => {
  const chain: HtmlElement[] = [];
  for (
    let current: HtmlElement | null = node;
    current && chain.length < 3;
    current = parentElement(current)
  )
    chain.push(current);
  return chain;
};
function adjacentBranches(node: HtmlElement, container: HtmlElement) {
  const right = nearAncestors(container);
  return nearAncestors(node).some(
    (left) => parentElement(left) && right.some((candidate) => areAdjacent(left, candidate)),
  );
}

export function structuralRelation(node: HtmlElement, container: HtmlElement) {
  spend(node, PAIR_WORK);
  if (contains(container, node, r.max_ancestor_depth)) return 'contained';
  if (contains(node, container, r.max_ancestor_depth)) return 'contains';
  if (targetsContainer(node, container)) return 'targets';
  if (labelsContainer(node, container)) return 'labelled';
  if (adjacentBranches(node, container)) return 'adjacent';
  return '';
}

export function pageOwned(
  node: HtmlElement,
  region: HtmlNode,
  containers: ReadonlySet<HtmlElement>,
) {
  return (
    outsideContainers(node, containers) &&
    regionNodeIsVisible(node) &&
    isElement(region) &&
    contains(region, node, r.max_ancestor_depth)
  );
}
