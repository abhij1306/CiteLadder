import { attribute, parentElement, type HtmlElement } from '../../web-evidence/html.ts';
import {
  elementsBelow,
  ownAttributes,
  perElement,
  plainText,
  readText,
  squashedText,
  wordCount,
} from './document-index.ts';
import { analysisPolicy, squash } from './policy.ts';

const authorship = analysisPolicy.facts.authorship;
export const NEXT_ACTION =
  /\b(?:apply|book|buy|contact|get started|join|register|request|schedule|sign up|start|subscribe|talk to|try)\b/iu;
const BYLINE_AT_START = new RegExp(`^(?:${authorship.byline_pattern})`);
const BYLINE_SUFFIX = new RegExp(`^(?:${authorship.byline_metadata_suffix_pattern})$`, 'i');
const SHORT_DATE_SOURCE = authorship.short_date_pattern.replaceAll(
  String.raw`\d`,
  String.raw`\p{Nd}`,
);
const SHORT_DATE = new RegExp(`^(?:${SHORT_DATE_SOURCE})$`, 'iu');
const METADATA_TOKENS = new Set([
  'author',
  'badge',
  'breadcrumb',
  'byline',
  'date',
  'eyebrow',
  'kicker',
  'metadata',
  'published',
  'tag',
  'timestamp',
]);
export const CTA_TOKENS = new Set(analysisPolicy.facts.cta_button_role_tokens);
const GENERIC_ITEM_LABELS = new Set(analysisPolicy.facts.generic_item_link_labels);

export const isGenericItemLabel = (value: string) =>
  GENERIC_ITEM_LABELS.has(squash(value).toLowerCase());

const attributeTokens = (node: HtmlElement) =>
  ['class', 'id', 'itemprop', 'rel', 'role']
    .map((name) => attribute(node, name))
    .join(' ')
    .toLowerCase()
    .match(/[a-z0-9]+/gu) ?? [];
const namesMetadata = ownAttributes((node) =>
  attributeTokens(node).some((token) => METADATA_TOKENS.has(token)),
);

const METADATA_PREFIX_CHARS = 16;
function isMetadataCopy(text: string) {
  const byline = BYLINE_AT_START.exec(text);
  if (byline) {
    const suffix = text.slice(byline[0].length).trim();
    return !suffix || BYLINE_SUFFIX.test(suffix);
  }
  const lowered = text.slice(0, METADATA_PREFIX_CHARS).toLowerCase();
  return (
    lowered.startsWith('published ') || lowered.startsWith('updated ') || SHORT_DATE.test(text)
  );
}

function hasMetadataAncestor(node: HtmlElement) {
  let current: HtmlElement | null = node;
  for (let depth = 0; depth < 4 && current; depth++) {
    if (namesMetadata(current)) return true;
    current = parentElement(current);
  }
  return false;
}

function hasShortCtaDescendant(node: HtmlElement) {
  if (wordCount(node) > 12) return false;
  for (const item of elementsBelow(node)) {
    const control =
      item.tagName === 'a' ||
      item.tagName === 'button' ||
      (item.tagName === 'input' && attribute(item, 'type') === 'submit');
    if (control && NEXT_ACTION.test(readText(item, plainText(item)))) return true;
  }
  return false;
}

export const isMetadataOrCta = perElement((node) => {
  const text = squashedText(node);
  if (!text || isMetadataCopy(text)) return true;
  if (attributeTokens(node).some((token) => CTA_TOKENS.has(token))) return true;
  return hasMetadataAncestor(node) || hasShortCtaDescendant(node);
});
