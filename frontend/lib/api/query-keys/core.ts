import { scopedKeys, type ProjectScope } from './scope';

export const authKeys = {
  all: ['auth'] as const,
  me: () => ['auth', 'me'] as const,
};

export const workspaceKeys = {
  all: ['workspaces'] as const,
  list: () => ['workspaces', 'list'] as const,
};

export function isWorkspaceAccessKey([domain, resource]: readonly unknown[]): boolean {
  return domain === 'workspaces' && (resource === 'list' || resource === 'access');
}

const isAccessRecoveryKey = (key: readonly unknown[]) =>
  key[0] === 'auth' || isWorkspaceAccessKey(key);

export function isAccessRecoveryQuery(
  query: Readonly<{
    queryKey: readonly unknown[];
    meta?: Record<string, unknown> | undefined;
  }>,
): boolean {
  return isAccessRecoveryKey(query.queryKey) || query.meta?.accessRecovery === true;
}

const projects = scopedKeys('projects');
export const projectKeys = {
  ...projects,
  summaries: (workspaceId: string) => ['projects', 'summaries', workspaceId] as const,
  detail: (projectId: string) => ['projects', 'detail', projectId] as const,
  isDetail: (key: readonly unknown[]) => key[0] === 'projects' && key[1] === 'detail',
  commandCenter: (scope: ProjectScope) => projects.read('command-center', scope),
  brandProfile: (scope: ProjectScope) => projects.read('brand-profile', scope),
  businessMap: (scope: ProjectScope) => projects.read('business-map', scope),
  brandFacts: (scope: ProjectScope) => projects.read('brand-facts', scope),
  factCheckPrompts: (scope: ProjectScope) => projects.read('fact-check-prompts', scope),
  themes: (scope: ProjectScope) => projects.read('themes', scope),
  probes: (scope: ProjectScope) => projects.read('probes', scope),
  probeQuote: (scope: ProjectScope, choice: { engines: readonly string[]; repetitions: number }) =>
    projects.read('probes', scope, 'quote', choice.engines, choice.repetitions),
  probeRead: (scope: ProjectScope, view: 'market' | 'objections', basis: string) =>
    projects.read('probes', scope, view, basis),
  markets: (scope: ProjectScope) => projects.read('markets', scope),
  rankTracking: (scope: ProjectScope) => projects.read('rank-tracking', scope),
  rankHistory: (scope: ProjectScope, keywordId: string) =>
    projects.read('rank-tracking', scope, 'history', keywordId),
};

const prompts = scopedKeys('prompts');
export const promptKeys = {
  ...prompts,
  sets: (scope: ProjectScope) => prompts.read('sets', scope),
  candidates: (scope: ProjectScope, promptSetId: string | null) =>
    prompts.read('candidates', scope, promptSetId),
  generate: (scope: ProjectScope) => prompts.read('generate', scope),
};

const topics = scopedKeys('topics');
export const topicKeys = {
  ...topics,
  list: (scope: ProjectScope) => topics.read('list', scope),
  seedQueries: (scope: ProjectScope) => topics.read('seed-queries', scope),
};

export const providerKeys = {
  all: ['providers'] as const,
  allConnections: () => ['providers', 'connections'] as const,
  allStates: () => ['providers', 'states'] as const,
  connections: (workspaceId: string) => ['providers', 'connections', workspaceId] as const,
  connection: (connectionId: string) => ['providers', 'connection', connectionId] as const,
  catalog: () => ['providers', 'catalog'] as const,
  states: (workspaceId: string) => ['providers', 'states', workspaceId] as const,
};
export const apiKeyKeys = {
  all: ['api-keys'] as const,
  list: (workspaceId: string) => ['api-keys', workspaceId] as const,
};

export const alertKeys = {
  all: ['alerts'] as const,
  settings: (projectId: string) => ['alerts', 'settings', projectId] as const,
};
export const agentConnectorKeys = {
  all: ['agent-connectors'] as const,
  list: (workspaceId: string | null) => ['agent-connectors', workspaceId] as const,
};
