import { randomUUID } from 'node:crypto';
import type { InternalLinkPage, InternalLinkPlacement } from '@citeladder/contracts/site-health';

import { policy } from '../config.ts';
import { pageLanguage, pathLocale, twinKey } from './internal-link-locale.ts';
import { plainText, sourcePlacements, stopWordsFor } from './internal-link-placements.ts';
import {
  cosine,
  pageName,
  pageVectors,
  passageVector,
  urlPath as path,
  type TermVector,
} from './internal-link-terms.ts';

const limits = policy.internal_links;

export type LinkContext = { twins?: string[]; language?: string; queries?: string[] };
export type CandidateSearch = { candidates: LinkCandidate[]; unscored_sources: number };

export type LinkCandidate = {
  id: string;
  source: string;
  target: string;
  key: string;
  similarity: number;
  placements: InternalLinkPlacement[];
};

export type LinkRequest = {
  id: string;
  candidates: { id: string; key: string }[];
  request: { state: Record<string, unknown>; questions: Record<string, unknown> };
};

const titleWords = (page: InternalLinkPage) =>
  new Set(
    pageName(page.title)
      .toLocaleLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? [],
  );

export function isVariant(a: InternalLinkPage, b: InternalLinkPage): boolean {
  if (a.page_kind !== 'product' || b.page_kind !== 'product') return false;
  const left = titleWords(a);
  const right = titleWords(b);
  const shared = [...left].filter((word) => right.has(word)).length;
  const different = left.size + right.size - 2 * shared;
  return shared >= 2 && different <= limits.variant_max_word_difference;
}

function pageState(page: InternalLinkPage) {
  return {
    title: page.title,
    h1: page.h1,
    url: path(page.url),
    page_type: page.page_kind,
    description: page.description,
    content: plainText(page.excerpt),
  };
}

const targetPath = (key: string) => `targets.${key}`;

function linkRequest(source: InternalLinkPage, targets: [LinkCandidate, InternalLinkPage][]) {
  const questions: Record<string, unknown> = {};
  const state: Record<string, unknown> = {};
  for (const [candidate, target] of targets) {
    const path = targetPath(candidate.key);
    state[candidate.key] = {
      ...pageState(target),
      contextual_inbound_links: target.contextual_inbound,
      placements: Object.fromEntries(
        candidate.placements.map((placement, index) => [`a${index}`, placement]),
      ),
    };
    questions[`link_${candidate.key}`] = {
      type: 'noul',
      instructions: limits.link_instructions.replaceAll('{target}', path),
      criteria: limits.link_criteria,
    };
    questions[`anchor_${candidate.key}`] = {
      type: 'choice',
      instructions: limits.anchor_instructions.replaceAll('{target}', path),
      criteria: {
        ...Object.fromEntries(
          candidate.placements.map((_placement, index) => [
            `a${index}`,
            `The exact source phrase and passage at \`${path}.placements.a${index}\``,
          ]),
        ),
        none: limits.no_placement_description,
      },
    };
  }
  return { state: { rubric: limits.rubric, source: pageState(source), targets: state }, questions };
}

export function linkRequests(
  pages: InternalLinkPage[],
  candidates: LinkCandidate[],
): LinkRequest[] {
  const byId = new Map(pages.map((page) => [page.analysis_id, page]));
  const grouped = Map.groupBy(candidates, (candidate) => candidate.source);
  return [...grouped].map(([sourceId, shortlist]) => ({
    id: randomUUID(),
    candidates: shortlist.map(({ id, key }) => ({ id, key })),
    request: linkRequest(
      byId.get(sourceId)!,
      shortlist.map((candidate) => [candidate, byId.get(candidate.target)!]),
    ),
  }));
}

function describe(page: InternalLinkPage, context: LinkContext = {}) {
  const locale = pathLocale(page.url);
  return {
    page,
    locale,
    stopWords: stopWordsFor(pageLanguage(locale, context.language)),
    twins: new Set([twinKey(page.url), ...(context.twins ?? []).map(twinKey)]),
    queries: context.queries ?? [],
  };
}

type LinkNode = ReturnType<typeof pageVectors<ReturnType<typeof describe>>>['nodes'][number];
type Search = { index: Map<string, LinkNode[]>; generic: ReadonlySet<string> };

const overlaps = (a: Set<string>, b: Set<string>) => [...a].some((key) => b.has(key));

function sharedTargets(source: LinkNode, passages: TermVector[], index: Search['index']) {
  const linked = new Set(source.page.contextual_targets);
  const blocked = new Set([...source.twins, ...source.page.contextual_targets.map(twinKey)]);
  const shared = new Set<LinkNode>();
  for (const passage of passages)
    for (const term of passage.keys())
      for (const target of index.get(term) ?? []) shared.add(target);
  return [...shared].filter(
    (target) =>
      target.page.url !== source.page.url &&
      !linked.has(target.page.url) &&
      target.locale === source.locale &&
      !overlaps(target.twins, blocked) &&
      !isVariant(source.page, target.page),
  );
}

function sourceCandidates(source: LinkNode, search: Search): LinkCandidate[] {
  const captured = source.page.source_passages ?? [];
  const passages = captured.map((passage) => passageVector(passage.text, source.stopWords));
  const ranked = sharedTargets(source, passages, search.index)
    .map((target) => ({
      target: target.page,
      similarity: Math.max(...passages.map((passage) => cosine(passage, target.vector))),
      placements: sourcePlacements(
        captured,
        {
          terms: new Set(target.vector.keys()),
          names: [target.page.h1, pageName(target.page.title)],
          queries: target.queries,
        },
        { stopWords: source.stopWords, generic: search.generic },
      ),
    }))
    .filter((item) => item.placements.length > 0)
    .toSorted((a, b) => b.similarity - a.similarity || a.target.url.localeCompare(b.target.url));
  const chosen: InternalLinkPage[] = [];
  const candidates: LinkCandidate[] = [];
  for (const { target, similarity, placements } of ranked) {
    if (chosen.length >= limits.targets_per_page) break;
    if (chosen.some((page) => isVariant(page, target))) continue;
    candidates.push({
      id: randomUUID(),
      source: source.page.analysis_id,
      target: target.analysis_id,
      key: `t${chosen.length}`,
      similarity,
      placements,
    });
    chosen.push(target);
  }
  return candidates;
}

export function linkCandidates(
  pages: InternalLinkPage[],
  options: { context?: Record<string, LinkContext>; deadline?: number } = {},
): CandidateSearch {
  const { nodes, generic } = pageVectors(
    pages.map((page) => describe(page, options.context?.[page.analysis_id])),
  );
  const index = new Map<string, LinkNode[]>();
  for (const target of nodes.filter((node) => node.page.eligible_target))
    for (const term of target.vector.keys()) index.set(term, [...(index.get(term) ?? []), target]);
  const deadline = options.deadline ?? Infinity;
  const candidates: LinkCandidate[] = [];
  let unscored = 0;
  for (const source of nodes) {
    if (!source.page.links_complete || !source.page.source_passages?.length) continue;
    if (performance.now() > deadline) unscored += 1;
    else candidates.push(...sourceCandidates(source, { index, generic }));
  }
  return { candidates, unscored_sources: unscored };
}

export type LinkPlanInput = {
  pages: InternalLinkPage[];
  context: Record<string, LinkContext>;
  budgetMs: number;
};

export function planLinks({ pages, context, budgetMs }: LinkPlanInput) {
  const search = linkCandidates(pages, { context, deadline: performance.now() + budgetMs });
  return { ...search, requests: linkRequests(pages, search.candidates) };
}
