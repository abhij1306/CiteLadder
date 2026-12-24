import {
  ancestors,
  attribute,
  childElements,
  elements,
  hasAttribute,
  parentElement,
  type HtmlElement,
  type HtmlNode,
} from '../../web-evidence/html.ts';
import { stripTrailing } from '../../text-order.ts';
import { analysisPolicy, limits, regionPolicy, squash } from './policy.ts';
import { isBreadcrumb } from './commerce-facts.ts';
import { isGenericItemLabel } from './copy.ts';
import {
  anchorsIn,
  chunksOf,
  elementsBelow,
  ownAttributes,
  perElement,
  plainText,
  readText,
} from './document-index.ts';
import {
  CHROME_REGIONS,
  containerName,
  enclosingContainer,
  elementRegion,
  outsideContainers,
  regionNodeIsVisible,
  role,
  regionText,
  structuralRelation,
  visiblePassages,
  visibleTextNodes,
  type PageScope,
} from './regions.ts';
import { widen } from '../../widen.ts';

const e = analysisPolicy.entity;
const PRICE = new RegExp(e.price_pattern, 'i');
const RESULT_COUNT = new RegExp(e.result_count_pattern, 'i');
const ZERO_RESULT_COUNT = new RegExp(e.zero_result_count_pattern, 'i');
const SORT = new Set(e.sort_control_tokens);
const FILTER = new Set(e.filter_control_tokens);
const VARIANT = new Set(analysisPolicy.traits.variant_form_fields);
const SKU_ATTRIBUTES = new Set(e.sku_attribute_tokens);
const DETAIL_PHRASES = new Set(e.product_detail_heading_phrases);
const RESULT_TOKENS = new Set(['count', 'matches', 'result', 'results']);
const PAGINATION_TOKENS = new Set(['pager', 'pagination', 'next-page', 'previous-page']);
const EMPTY_STATE_TOKENS = new Set(['empty-state', 'no-results', 'nothing-found']);
const EMPTY_NOUNS = new Set(['result', 'results', 'item', 'items', 'product', 'products']);
const AFFORDANCE_TAGS = new Set([
  'a',
  'button',
  'fieldset',
  'form',
  'nav',
  'output',
  'p',
  'select',
  'span',
  'strong',
]);
const EXCLUDED_COLLECTION_TAGS = new Set(['aside', 'footer', 'header', 'nav']);
const EXCLUDED_COLLECTION_ROLES = new Set([
  'banner',
  'complementary',
  'contentinfo',
  'navigation',
  'search',
]);
const EXPLICIT_LIST_ROLES = new Set(['feed', 'grid', 'list', 'listbox']);
const EXPLICIT_LIST_TOKENS = new Set(['catalog', 'grid', 'items', 'list', 'products', 'results']);

export function emptyEntityFacts() {
  return {
    region: { source: '', card_list_count: 0 },
    product: {
      has_primary_price: false,
      has_product_detail_heading: false,
      has_purchase_control: false,
      has_variant_control: false,
      has_sku_marker: false,
      brand_names: widen<string[]>([]),
    },
    listing: {
      largest_card_list_size: 0,
      distinct_card_list_targets: 0,
      has_result_count: false,
      has_sort_control: false,
      has_filter_control: false,
      has_facet_control: false,
      has_pagination: false,
      has_empty_state: false,
      collection_evidence: emptyCollection(),
    },
    location: { address_entity_count: 0, has_phone: false, has_hours: false },
  };
}
type Affordance = { class: string; relation: string; text: string };
const emptyCollection = () => ({
  container: { tag: '', label: '', item_count: 0, distinct_targets: 0 },
  affordances: widen<Affordance[]>([]),
  items: widen<{ title: string; url: string }[]>([]),
});

const wordTokens = (value: string) => value.toLowerCase().match(/[a-z0-9]+/gu) ?? [];
function normalizedTokens(value: string) {
  const lowered = value.toLowerCase();
  return new Set([
    ...wordTokens(lowered),
    ...lowered.split(/[^a-z0-9-]+/u).filter((chunk) => chunk.includes('-')),
  ]);
}
const attributeBlob = ownAttributes((node) =>
  ['name', 'id', 'class', 'aria-label', 'data-testid', 'value']
    .map((name) => attribute(node, name))
    .join(' ')
    .toLowerCase()
    .slice(0, limits.meta_chars),
);
const intersects = (tokens: Set<string>, vocabulary: ReadonlySet<string>) =>
  [...tokens].some((token) => vocabulary.has(token));
const blobHas = (blob: string, vocabulary: ReadonlySet<string>) =>
  intersects(normalizedTokens(blob), vocabulary) ||
  [...vocabulary].some((token) => token.includes('-') && blob.includes(token));
const matchesTokens = (node: HtmlElement, vocabulary: ReadonlySet<string>) =>
  intersects(normalizedTokens(attributeBlob(node)), vocabulary);

const find = (node: HtmlNode, test: (item: HtmlElement) => boolean) =>
  [...elements(node)].filter(
    (item) =>
      item !== node &&
      test(item) &&
      regionNodeIsVisible(item) &&
      !CHROME_REGIONS.has(elementRegion(item)),
  );

function hasPriceOutsideCards(page: PageScope) {
  let scanned = 0;
  for (const text of visibleTextNodes(page.region)) {
    if (++scanned > regionPolicy.max_containers_scanned) break;
    const chunk = text.value.trim();
    const parent = parentElement(text);
    if (!chunk || !PRICE.test(chunk) || !parent) continue;
    if (!CHROME_REGIONS.has(elementRegion(parent)) && outsideContainers(parent, page.cards))
      return true;
  }
  return false;
}

const MAX_BRANDS = 8;
function brandNames(page: PageScope) {
  const names = new Set<string>();
  for (const node of find(
    page.region,
    (item) => attribute(item, 'itemprop') === 'brand' || hasAttribute(item, 'data-brand'),
  )) {
    if (!outsideContainers(node, page.cards)) continue;
    const value = (attribute(node, 'data-brand') || plainText(node)).trim();
    if (value) names.add(value.slice(0, 256));
    if (names.size >= MAX_BRANDS) break;
  }
  return [...names];
}

function hasDetailHeading(page: PageScope) {
  for (const node of find(page.region, (item) =>
    ['h2', 'h3', 'button', 'summary'].includes(item.tagName),
  )) {
    if (!outsideContainers(node, page.cards)) continue;
    const normalized = wordTokens(readText(node)).join(' ');
    if (DETAIL_PHRASES.has(normalized)) return true;
    if (
      ['button', 'summary'].includes(node.tagName) &&
      [...DETAIL_PHRASES].some((phrase) => normalized.startsWith(`${phrase} `))
    )
      return true;
  }
  return false;
}

function addsToCart(action: string) {
  const target = action.trim().toLowerCase();
  const page = target.split(/[?#]/u, 1)[0]?.split('/').findLast(Boolean) ?? '';
  return (
    !e.cart_page_names.includes(page) &&
    e.cart_form_action_tokens.some((token) => target.includes(token))
  );
}

function hasPurchaseControl(page: PageScope) {
  const owned = (node: HtmlElement) => outsideContainers(node, page.cards);
  const forms = find(
    page.region,
    (item) => item.tagName === 'form' && hasAttribute(item, 'action'),
  );
  if (forms.some((form) => owned(form) && addsToCart(attribute(form, 'action')))) return true;
  return find(
    page.region,
    (item) =>
      item.tagName === 'button' ||
      (item.tagName === 'input' && attribute(item, 'type') === 'submit') ||
      (item.tagName === 'a' && hasAttribute(item, 'href')),
  ).some((control) => {
    if (!owned(control)) return false;
    const blob = `${attributeBlob(control)} ${readText(control, plainText(control)).toLowerCase()}`;
    return e.cart_markers.some((marker) => blob.includes(marker));
  });
}

const namesVariant = (text: string) => intersects(normalizedTokens(text), VARIANT);

function variantLabels(page: PageScope) {
  const labelsFor = new Map<string, HtmlElement[]>();
  const withId = new Map<string, HtmlElement[]>();
  const add = (index: Map<string, HtmlElement[]>, key: string, node: HtmlElement) => {
    const nodes = index.get(key);
    if (nodes) nodes.push(node);
    else if (key) index.set(key, [node]);
  };
  for (const node of find(
    page.region,
    (item) => hasAttribute(item, 'id') || (item.tagName === 'label' && hasAttribute(item, 'for')),
  )) {
    if (!outsideContainers(node, page.cards)) continue;
    add(withId, attribute(node, 'id'), node);
    if (node.tagName === 'label') add(labelsFor, attribute(node, 'for'), node);
  }
  const holdsVariant = perElement((node) => namesVariant(regionText(node)));
  const named = (index: Map<string, HtmlElement[]>) => {
    const known = new Map<string, boolean>();
    return (key: string) => {
      const found = known.get(key) ?? (index.get(key) ?? []).some(holdsVariant);
      known.set(key, found);
      return found;
    };
  };
  const [labelled, referenced] = [named(labelsFor), named(withId)];

  const associated = perElement(
    (control) =>
      labelled(attribute(control, 'id').trim()) ||
      attribute(control, 'aria-labelledby').split(/\s+/u).some(referenced),
  );
  const visibleVariantLabel = perElement(
    (label) =>
      outsideContainers(label, page.cards) && regionNodeIsVisible(label) && holdsVariant(label),
  );
  const labelTarget = ownAttributes((label) => attribute(label, 'for').trim());
  const variantGroup = perElement((group) => {
    if (namesVariant(attribute(group, 'aria-label')) || associated(group)) return true;
    const legend = childElements(group).find((node) => node.tagName === 'legend');
    return Boolean(
      group.tagName === 'fieldset' && legend && regionNodeIsVisible(legend) && holdsVariant(legend),
    );
  });
  const enclosing = (control: HtmlElement, test: (node: HtmlElement) => boolean) => {
    let depth = 0;
    for (const ancestor of ancestors(control)) {
      if (++depth > regionPolicy.max_ancestor_depth || ancestor === page.region) break;
      if (test(ancestor)) return ancestor;
    }
    return null;
  };
  const implicit = (control: HtmlElement) => {
    const label = enclosing(control, (node) => node.tagName === 'label');
    if (!label) return false;
    const target = labelTarget(label);
    return (!target || target === attribute(control, 'id').trim()) && visibleVariantLabel(label);
  };
  const grouped = (control: HtmlElement) => {
    if (control.tagName !== 'input' || attribute(control, 'type') !== 'radio') return false;
    const group = enclosing(
      control,
      (node) => node.tagName === 'fieldset' || ['group', 'radiogroup'].includes(role(node)),
    );
    return group !== null && variantGroup(group);
  };
  return (control: HtmlElement) =>
    matchesTokens(control, VARIANT) || associated(control) || implicit(control) || grouped(control);
}

function hasVariantControl(page: PageScope) {
  const variantIdentity = variantLabels(page);
  for (const select of find(page.region, (item) => item.tagName === 'select')) {
    if (!outsideContainers(select, page.cards)) continue;
    if (matchesTokens(select, SORT) || matchesTokens(select, FILTER)) continue;
    if (!variantIdentity(select)) continue;
    if (find(select, (item) => item.tagName === 'option').length >= e.variant_min_options)
      return true;
  }
  const names = new Map<string, number>();
  for (const radio of find(
    page.region,
    (item) => item.tagName === 'input' && attribute(item, 'type') === 'radio',
  )) {
    const name = attribute(radio, 'name').trim().toLowerCase();
    if (outsideContainers(radio, page.cards) && name && variantIdentity(radio))
      names.set(name, (names.get(name) ?? 0) + 1);
  }
  return [...names.values()].some((count) => count >= e.variant_min_options);
}

function hasSkuMarker(page: PageScope) {
  return find(
    page.region,
    (item) =>
      attribute(item, 'itemprop') === 'sku' ||
      hasAttribute(item, 'data-sku') ||
      hasAttribute(item, 'id'),
  ).some(
    (node) =>
      outsideContainers(node, page.cards) &&
      (attribute(node, 'itemprop').trim().toLowerCase() === 'sku' ||
        node.attrs.some((item) => SKU_ATTRIBUTES.has(item.name.trim().toLowerCase()))),
  );
}

const isPagination = perElement((node) => {
  const rel = normalizedTokens(attribute(node, 'rel'));
  return (
    ['next', 'prev', 'previous'].some((token) => rel.has(token)) ||
    blobHas(attributeBlob(node), PAGINATION_TOKENS) ||
    (node.tagName === 'nav' && attribute(node, 'aria-label').toLowerCase().includes('pagination'))
  );
});

function insideExcludedCollection(node: HtmlElement, region: HtmlNode, allowPagination = false) {
  let current: HtmlElement | null = node;
  for (let depth = 0; depth < regionPolicy.max_ancestor_depth && current; depth++) {
    if (current === region) return false;
    const excluded =
      EXCLUDED_COLLECTION_TAGS.has(current.tagName) ||
      EXCLUDED_COLLECTION_ROLES.has(role(current)) ||
      isBreadcrumb(current);
    const navigation = current.tagName === 'nav' || role(current) === 'navigation';
    if (excluded && !(allowPagination && navigation && isPagination(current))) return true;
    current = parentElement(current);
  }
  return true;
}

function isResultCount(node: HtmlElement, blob: string) {
  const text = readText(node);
  if (!text || !RESULT_COUNT.test(text)) return false;
  return (
    node.tagName === 'output' ||
    role(node) === 'status' ||
    hasAttribute(node, 'aria-live') ||
    blobHas(blob, RESULT_TOKENS)
  );
}

function isEmptyState(node: HtmlElement, blob: string) {
  const parts = stripTrailing(readText(node).toLowerCase(), '.!').split(' ', 5).filter(Boolean);
  const [first, second, third] = parts;
  const emptyNoun = second !== undefined && EMPTY_NOUNS.has(second);
  const counted = parts.length === 2 && first === '0' && emptyNoun;
  const none =
    (parts.length === 2 || (parts.length === 3 && (third === 'available' || third === 'found'))) &&
    first === 'no' &&
    emptyNoun;
  const nothing = parts.length === 2 && first === 'nothing' && second === 'found';
  return blobHas(blob, EMPTY_STATE_TOKENS) || counted || none || nothing;
}

function affordanceClass(node: HtmlElement) {
  const blob = attributeBlob(node);
  if (isResultCount(node, blob)) return 'result_count';
  if (matchesTokens(node, SORT)) return 'sort';
  if (matchesTokens(node, FILTER)) return normalizedTokens(blob).has('facet') ? 'facet' : 'filter';
  if (isPagination(node)) return 'pagination';
  return isEmptyState(node, blob) ? 'empty_state' : '';
}
const couldBeAffordance = (node: HtmlElement) => {
  if (AFFORDANCE_TAGS.has(node.tagName)) return true;
  const blob = attributeBlob(node);
  return [RESULT_TOKENS, PAGINATION_TOKENS, EMPTY_STATE_TOKENS].some((vocabulary) =>
    blobHas(blob, vocabulary),
  );
};

function collectionAffordances(region: HtmlNode) {
  const found: { node: HtmlElement; kind: string }[] = [];
  let scanned = 0;
  for (const node of elements(region)) {
    if (++scanned > regionPolicy.max_containers_scanned) break;
    if (insideExcludedCollection(node, region, true) || !couldBeAffordance(node)) continue;
    const kind = affordanceClass(node);
    if (kind) found.push({ node, kind });
  }
  return found;
}

function isExplicitList(node: HtmlElement) {
  if (EXPLICIT_LIST_ROLES.has(role(node))) return true;
  if (!['div', 'ol', 'section', 'ul'].includes(node.tagName)) return false;
  const identity = ['id', 'class', 'aria-label'].map((name) => attribute(node, name)).join(' ');
  return wordTokens(identity).some((token) => EXPLICIT_LIST_TOKENS.has(token));
}

function listingContainers(page: PageScope) {
  const containers = [...page.cards].filter((node) => !insideExcludedCollection(node, page.region));
  const known = new Set(page.cards);
  let scanned = 0;
  for (const node of elements(page.region)) {
    if (++scanned > regionPolicy.max_containers_scanned) break;
    if (known.has(node) || insideExcludedCollection(node, page.region) || !isExplicitList(node))
      continue;
    known.add(node);
    containers.push(node);
  }
  return containers;
}

function cardTarget(anchor: HtmlElement, baseUrl: string) {
  if (!regionNodeIsVisible(anchor)) return '';
  const href = attribute(anchor, 'href').trim();
  if (
    !href ||
    analysisPolicy.facts.non_navigable_href_prefixes.some((prefix) =>
      href.toLowerCase().startsWith(prefix),
    )
  )
    return '';
  try {
    const target = new URL(href, baseUrl);
    return ['http:', 'https:'].includes(target.protocol) ? target.href : '';
  } catch {
    return '';
  }
}

function cardTitle(anchor: HtmlElement) {
  const ariaLabel = squash(attribute(anchor, 'aria-label'));
  if (ariaLabel && !isGenericItemLabel(ariaLabel)) return ariaLabel;
  const label = squash(regionText(anchor));
  if (label && !isGenericItemLabel(label)) return label;
  const alternative = squash(
    [...elementsBelow(anchor)]
      .filter((node) => node.tagName === 'img' && regionNodeIsVisible(node))
      .map((image) => attribute(image, 'alt'))
      .join(' '),
  );
  return isGenericItemLabel(alternative) ? '' : alternative;
}

function cardObservation(container: HtmlElement, targetOf: (anchor: HtmlElement) => string) {
  let items = 0;
  const targets = new Set<string>();
  const details: { title: string; url: string }[] = [];
  for (const child of childElements(container)) {
    let hasTarget = false;
    for (const anchor of anchorsIn(child)) {
      const target = targetOf(anchor);
      if (!target) continue;
      hasTarget = true;
      targets.add(target);
      if (details.length >= limits.evidence_urls || details.some((row) => row.url === target))
        continue;
      const title = cardTitle(anchor);
      if (title)
        details.push({
          title: title.slice(0, limits.heading_chars),
          url: target.slice(0, limits.url_chars),
        });
    }
    if (!hasTarget) continue;
    items++;
  }
  return { items, targets: targets.size, details };
}

const evidenceText = perElement((node) => {
  let text = '';
  for (const chunk of chunksOf(node, visiblePassages)) {
    text += `${text && ' '}${squash(chunk)}`;
    if (text.length >= limits.cta_text_chars) break;
  }
  return text.slice(0, limits.cta_text_chars);
});

function observeCollection(
  container: HtmlElement,
  affordances: { node: HtmlElement; kind: string }[],
  containers: Set<HtmlElement>,
  targetOf: (anchor: HtmlElement) => string,
) {
  const { items, targets, details } = cardObservation(container, targetOf);
  const name = containerName(container);
  const found: Affordance[] = [];
  const seen = new Set<string>();
  for (const { node, kind } of affordances) {
    const relation = structuralRelation(node, container);
    if (!relation || (kind === 'empty_state' && enclosingContainer(node, containers) !== container))
      continue;
    if (seen.has(`${kind}|${relation}`)) continue;
    seen.add(`${kind}|${relation}`);
    found.push({ class: kind, relation, text: evidenceText(node) });
    if (found.length >= regionPolicy.shape_max_children) break;
  }
  const identity = `${name.label.toLowerCase()} ${attributeBlob(container)}`.replaceAll(' ', '-');
  return {
    evidence: {
      container: { ...name, item_count: items, distinct_targets: targets },
      affordances: found,
      items: details,
    },
    recommendation: analysisPolicy.regions.content_recommendation_tokens.some((token) =>
      identity.includes(token),
    ),
  };
}

function maxBy<T>(items: T[], key: (item: T) => number[]): T | undefined {
  let best: T | undefined;
  let bestKey: number[] = [];
  for (const item of items) {
    const value = key(item);
    const greater = value.findIndex((part, index) => part !== bestKey[index]);
    if (best === undefined || (greater !== -1 && value[greater]! > bestKey[greater]!)) {
      best = item;
      bestKey = value;
    }
  }
  return best;
}

function listingFacts(page: PageScope) {
  const affordances = collectionAffordances(page.region);
  const containers = listingContainers(page);
  const containerSet = new Set(containers);
  const targetOf = perElement((anchor) => cardTarget(anchor, page.baseUrl));
  const observations = containers.map((item) =>
    observeCollection(item, affordances, containerSet, targetOf),
  );
  const size = (item: (typeof observations)[number]) => item.evidence.container;
  const largest = maxBy(observations, (item) => [
    size(item).item_count,
    size(item).distinct_targets,
  ]);
  const selected = maxBy(
    observations.filter((item) => !item.recommendation),
    (item) => [
      size(item).item_count,
      item.evidence.affordances.length,
      size(item).distinct_targets,
    ],
  );
  const evidence = selected?.evidence ?? emptyCollection();
  const classes = new Set(evidence.affordances.map((item) => item.class));
  const countsNone = evidence.affordances.some(
    (item) => item.class === 'result_count' && ZERO_RESULT_COUNT.test(item.text),
  );
  return {
    largest_card_list_size: largest?.evidence.container.item_count ?? 0,
    distinct_card_list_targets: largest?.evidence.container.distinct_targets ?? 0,
    has_result_count: classes.has('result_count'),
    has_sort_control: classes.has('sort'),
    has_filter_control: classes.has('filter') || classes.has('facet'),
    has_facet_control: classes.has('facet'),
    has_pagination: classes.has('pagination'),
    has_empty_state:
      classes.has('empty_state') ||
      countsNone ||
      (!selected &&
        affordances.some(
          (item) =>
            item.kind === 'empty_state' ||
            (item.kind === 'result_count' && ZERO_RESULT_COUNT.test(evidenceText(item.node))),
        )),
    collection_evidence: evidence,
  };
}

function locationFacts(region: HtmlNode) {
  return {
    address_entity_count: find(
      region,
      (item) => item.tagName === 'address' || attribute(item, 'itemprop') === 'address',
    ).length,
    has_phone:
      find(region, (item) => item.tagName === 'a' && attribute(item, 'href').startsWith('tel:'))
        .length > 0,
    has_hours:
      find(region, (item) =>
        ['openingHours', 'openingHoursSpecification'].includes(attribute(item, 'itemprop')),
      ).length > 0,
  };
}

export function entityFacts(page: PageScope) {
  return {
    region: { source: page.source, card_list_count: page.cards.size },
    product: {
      has_primary_price: hasPriceOutsideCards(page),
      has_product_detail_heading: hasDetailHeading(page),
      has_purchase_control: hasPurchaseControl(page),
      has_variant_control: hasVariantControl(page),
      has_sku_marker: hasSkuMarker(page),
      brand_names: brandNames(page),
    },
    listing: listingFacts(page),
    location: locationFacts(page.region),
  };
}
