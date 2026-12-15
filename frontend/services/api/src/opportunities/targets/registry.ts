import { actionTargetKindSchema, type ActionTargetKind } from '@citeladder/contracts/actions';

import type { ActionMember } from '../../analysis/opportunities/actions.ts';
import { targetColumns, targetKey, type TargetRef } from '../../analysis/opportunities/targets.ts';
import { policy } from '../../config.ts';
import type { Database } from '../../db/database.ts';
import { notFound } from '../../errors.ts';
import { earnedPageTarget } from './earned-page.ts';
import { issueFamilyTarget } from './issue-family.ts';
import {
  ActionTargetError,
  type ActionTarget,
  type ActionTargetModule,
  type AgentNamedTargetModule,
  type DeclaredMember,
  type TargetAction,
  type TargetScope,
} from './kind.ts';
import { pageKey, pageTarget } from './page.ts';
import { plannedPageKey, plannedPageTarget } from './planned-page.ts';
import { plainTarget } from './shared.ts';

export { ActionTargetError, type ActionTarget } from './kind.ts';
export { actionPageUrl } from './page.ts';
export { plannedPageKey } from './planned-page.ts';
export { storedCohort } from './issue-family.ts';

const p = policy.opportunity.actions;

const TARGETS: { readonly [K in ActionTargetKind]: ActionTargetModule<K> } = {
  page: pageTarget,
  earned_page: earnedPageTarget,
  product: plainTarget('product'),
  category: plainTarget('category'),
  query: plainTarget('query'),
  prompt: plainTarget('prompt'),
  planned_page: plannedPageTarget,
  issue_family: issueFamilyTarget,
  catalog: plainTarget('catalog'),
};

export type AgentTargetKind = (typeof p.AGENT_TARGET_KINDS)[number];
const NAMED: { readonly [K in AgentTargetKind]: AgentNamedTargetModule<K> } = {
  page: pageTarget,
  planned_page: plannedPageTarget,
};

const AGENT_KINDS: readonly unknown[] = p.AGENT_TARGET_KINDS;
export const isAgentTargetKind = (kind: unknown): kind is AgentTargetKind =>
  AGENT_KINDS.includes(kind);

const moduleOf = (action: Pick<TargetAction, 'target_kind'>): ActionTargetModule =>
  TARGETS[actionTargetKindSchema.parse(action.target_kind)];

function target(
  member: Pick<ActionMember, 'target' | 'label_hint' | 'title'>,
  group_key: string,
  kind: ActionTargetKind,
  { url = null, prompt = null }: { url?: string | null; prompt?: string | null } = {},
): ActionTarget {
  const theme = targetColumns(member.target).target_theme;
  return {
    group_key,
    kind,
    label: [...(url || member.label_hint || theme || member.title)]
      .slice(0, p.ACTION_LABEL_MAX_CHARS)
      .join(''),
    url,
    prompt_id: prompt,
  };
}

type Member = Pick<ActionMember, 'target' | 'label_hint' | 'title'>;
type SearchRef = Extract<TargetRef, { kind: 'demand' | 'search_gap' | 'rank_keyword' }>;
const SEARCH_KINDS = new Set<TargetRef['kind']>(['demand', 'search_gap', 'rank_keyword']);
const isSearchRef = (ref: TargetRef): ref is SearchRef => SEARCH_KINDS.has(ref.kind);
const queryTarget = (member: Member, query: string) =>
  target(member, `query:${query.toLowerCase().trim()}`, 'query');

function searchTargetOf(member: Member, ref: SearchRef, key: string): ActionTarget {
  if (ref.url) return target(member, pageKey(ref.url), 'page', { url: ref.url });
  switch (ref.kind) {
    case 'demand':
      return ref.query ? queryTarget(member, ref.query) : target(member, key, 'query');
    case 'search_gap': {
      const planned = plannedPageKey(ref.keyword);
      return planned ? target(member, planned, 'planned_page') : target(member, key, 'query');
    }
    case 'rank_keyword':
      return queryTarget(member, ref.keyword);
    default: {
      const unknownTarget: never = ref;
      throw new Error(`Unknown search target: ${JSON.stringify(unknownTarget)}`);
    }
  }
}

export function actionTargetOf(
  member: Pick<ActionMember, 'target' | 'label_hint' | 'title'>,
): ActionTarget {
  const ref = member.target;
  const key = targetKey(ref);
  const page = (url: string) => target(member, pageKey(url), 'page', { url });
  if (isSearchRef(ref)) return searchTargetOf(member, ref, key);
  switch (ref.kind) {
    case 'issue_family':
      return target(member, key, 'issue_family');
    case 'earned_page':
      return target(member, `earned:${key}`, 'earned_page', { url: ref.url });
    case 'product':
      return target(member, key, 'product');
    case 'category':
      return target(member, key, 'category');
    case 'catalog':
      return target(member, key, 'catalog');
    case 'prompt':
      return target(member, key, 'prompt', { prompt: ref.prompt_id });
    case 'prompt_index':
      return target(member, key, 'prompt');
    case 'site_page':
    case 'site_change':
    case 'link_source':
      return page(ref.url);
    case 'planned_page':
      return target(member, ref.key, 'planned_page');
    default: {
      const unknownTarget: never = ref;
      throw new Error(`Unknown Opportunity target: ${JSON.stringify(unknownTarget)}`);
    }
  }
}

export async function namedTarget(
  db: Database,
  scope: TargetScope,
  kind: string,
  rawText: string,
): Promise<{ kind: AgentTargetKind; key: string; url: string | null; text: string }> {
  if (!isAgentTargetKind(kind)) throw new ActionTargetError('Unsupported Agent target');
  const text = rawText.trim();
  const project = await db
    .selectFrom('projects')
    .select('website_url')
    .where('id', '=', scope.projectId)
    .where('workspace_id', '=', scope.workspaceId)
    .executeTakeFirst();
  if (!project) throw notFound('Project');
  const identity = await NAMED[kind].named({ db, scope, website: project.website_url, text });
  return { kind, text, ...identity };
}

export const declarationTargets = (
  db: Database,
  action: TargetAction,
  members: readonly DeclaredMember[],
  website: string,
) => moduleOf(action).declarationTargets({ db, action, members, website });

export const targetDetail = (
  db: Database,
  action: TargetAction,
  declaredMemberIds: readonly string[],
) => moduleOf(action).detail({ db, action, declaredMemberIds });

export const targetAgentContext = (db: Database, scope: TargetScope, action: TargetAction) =>
  moduleOf(action).agentContext({ db, scope, action });
