import { useCallback } from 'react';

import { useOptionalProjectContext } from '@/lib/project/project-scope';
import { isAppRoute } from '@/lib/navigation/app-route';

export const PROJECT_PARAM = 'project';
const WORKSPACE_PARAM = 'workspace';
const INVITATION_TOKEN_PARAM = 'token';

export function projectDestination(
  pathname: string,
  search: URLSearchParams | null,
  projectId: string,
): string {
  const params = new URLSearchParams(search?.toString() ?? '');
  params.set(PROJECT_PARAM, projectId);
  params.delete(WORKSPACE_PARAM);
  return `${pathname}?${params.toString()}`;
}

export function workspaceDestination(
  pathname: string,
  search: URLSearchParams | null,
  workspaceId: string,
): string {
  const params = new URLSearchParams(search?.toString() ?? '');
  params.set(WORKSPACE_PARAM, workspaceId);
  params.delete(PROJECT_PARAM);
  params.delete(INVITATION_TOKEN_PARAM);
  return `${pathname}?${params.toString()}`;
}

export function newProjectDestination(workspaceId: string | null): string {
  const params = new URLSearchParams({ new: '1' });
  return workspaceId
    ? workspaceDestination('/onboarding', params, workspaceId)
    : `/onboarding?${params.toString()}`;
}

export function scopedNavigationDestination({
  href,
  scope,
  projectId,
  workspaceId,
}: Readonly<{
  href: string;
  scope: 'project' | 'workspace';
  projectId: string | null;
  workspaceId: string | null;
}>): string {
  if (!isAppRoute(href)) throw new Error('Expected an internal app route');
  const hashIndex = href.indexOf('#');
  const hash = hashIndex === -1 ? '' : href.slice(hashIndex);
  const pathAndSearch = hashIndex === -1 ? href : href.slice(0, hashIndex);
  const queryIndex = pathAndSearch.indexOf('?');
  const pathname = queryIndex === -1 ? pathAndSearch : pathAndSearch.slice(0, queryIndex);
  const search =
    queryIndex === -1 ? null : new URLSearchParams(pathAndSearch.slice(queryIndex + 1));
  if (scope === 'workspace') {
    return workspaceId ? `${workspaceDestination(pathname, search, workspaceId)}${hash}` : href;
  }
  return projectId ? `${projectDestination(pathname, search, projectId)}${hash}` : href;
}

export function useProjectHref() {
  const activeProjectId = useOptionalProjectContext()?.activeProjectId ?? null;
  return useCallback(
    (href: string, projectId: string | null = activeProjectId) =>
      scopedNavigationDestination({ href, scope: 'project', projectId, workspaceId: null }),
    [activeProjectId],
  );
}
