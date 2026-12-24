import {
  attribute,
  elements,
  hasAttribute,
  type HtmlElement,
  type HtmlNode,
} from '../../web-evidence/html.ts';
import {
  elementPositions,
  firstWithin,
  hiddenFromReaders,
  nearest,
  ownAttributes,
  ownsText,
} from './document-index.ts';
import { limits, squash } from './policy.ts';
import { referenceSnippet } from './reference-snippet.ts';

const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const CONTROLS = new Set(['input', 'select', 'textarea', 'button']);
const inputType = (node: HtmlElement) => attribute(node, 'type').trim().toLowerCase();

const namesReaders = (node: HtmlElement) =>
  ownsText(node) || (node.tagName === 'img' && attribute(node, 'alt').trim() !== '');
const describes = elementPositions(namesReaders);
const describesAloud = elementPositions((node) => namesReaders(node) && !hiddenFromReaders(node));
const hasReferencedText = (node: HtmlElement) => Boolean(firstWithin(node, describes));
const hasAccessibleText = (node: HtmlElement) => Boolean(firstWithin(node, describesAloud));

function hasNativeName(control: HtmlElement) {
  if (control.tagName === 'button' && hasAccessibleText(control)) return true;
  if (control.tagName !== 'input') return false;
  const type = inputType(control);
  if (['button', 'submit', 'reset'].includes(type))
    return Boolean(attribute(control, 'value').trim()) || type === 'submit' || type === 'reset';
  return type === 'image' && Boolean(attribute(control, 'alt').trim());
}

const LABELABLE = new Set(['button', 'input', 'meter', 'output', 'progress', 'select', 'textarea']);
const labelable = (node: HtmlElement) =>
  LABELABLE.has(node.tagName) && !(node.tagName === 'input' && inputType(node) === 'hidden');

const labelables = elementPositions(labelable);
const enclosingLabel = nearest((node) => node.tagName === 'label');
const namesItsControl = ownAttributes((label) => hasAttribute(label, 'for'));

function hasAssociatedLabel(control: HtmlElement, explicit: Set<HtmlElement>) {
  if (explicit.has(control)) return true;
  const label = enclosingLabel(control);
  if (!label || namesItsControl(label)) return false;
  return firstWithin(label, labelables) === control && hasAccessibleText(label);
}

function hasName(control: HtmlElement, explicit: Set<HtmlElement>, labelled: Map<string, boolean>) {
  return (
    Boolean(attribute(control, 'aria-label').trim()) ||
    attribute(control, 'aria-labelledby')
      .split(/\s+/u)
      .some((reference) => labelled.get(reference) === true) ||
    hasNativeName(control) ||
    hasAssociatedLabel(control, explicit) ||
    Boolean(attribute(control, 'title').trim())
  );
}

const identifier = (control: HtmlElement, name: string) =>
  squash(attribute(control, name)).slice(0, limits.accessibility_identifier_chars);

function controlFacts(root: HtmlNode) {
  const all = [...elements(root)];
  const controls = all.filter(
    (node) =>
      CONTROLS.has(node.tagName) &&
      !(node.tagName === 'input' && inputType(node) === 'hidden') &&
      !hiddenFromReaders(node),
  );
  const referenced = new Set(
    controls.flatMap((control) => attribute(control, 'aria-labelledby').split(/\s+/u)),
  );
  const firstWithId = new Map<string, HtmlElement>();
  for (const node of all) {
    const id = attribute(node, 'id').trim();
    if (id && !firstWithId.has(id)) firstWithId.set(id, node);
  }
  const explicit = new Set(
    all.flatMap((node) => {
      if (node.tagName !== 'label' || !hasAccessibleText(node)) return [];
      const target = firstWithId.get(attribute(node, 'for').trim());
      return target && hasAttribute(node, 'for') ? [target] : [];
    }),
  );
  const labelled = new Map<string, boolean>();
  for (const node of all) {
    const id = attribute(node, 'id').trim();
    if (id && referenced.has(id)) labelled.set(id, hasReferencedText(node));
  }
  const unnamed = controls.flatMap((control, index) =>
    hasName(control, explicit, labelled) ? [] : [{ control, ordinal: index + 1 }],
  );
  const missing = unnamed
    .slice(0, limits.accessibility_control_descriptors)
    .map(({ control, ordinal }) => ({
      tag: control.tagName,
      type: control.tagName === 'input' ? inputType(control) || 'text' : control.tagName,
      id: identifier(control, 'id'),
      name: identifier(control, 'name'),
      ordinal,
    }));
  const first = unnamed[0];
  return {
    count: controls.length,
    unnamed: unnamed.length,
    missing,
    snippet: first ? referenceSnippet(first.control) : null,
  };
}

export function accessibilityFacts(root: HtmlNode, maxHeadings: number) {
  const { count, unnamed, missing, snippet } = controlFacts(root);
  const levels = [...elements(root)]
    .filter((node) => HEADINGS.has(node.tagName) && !hiddenFromReaders(node))
    .map((node) => Number(node.tagName[1]));
  const skips = levels.filter((level, index) => index > 0 && level > levels[index - 1]! + 1).length;
  const html = elements(root, 'html').next().value;
  return {
    control_count: count,
    controls_missing_accessible_name: unnamed,
    controls_missing_accessible_name_descriptors: missing,
    controls_missing_accessible_name_snippet: snippet,
    heading_levels: levels.slice(0, maxHeadings),
    heading_level_skips: skips,
    document_language: html ? attribute(html, 'lang').trim().slice(0, 32) : '',
  };
}
