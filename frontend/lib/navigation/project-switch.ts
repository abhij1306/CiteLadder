import { useLocation, useNavigate } from 'react-router-dom';
import { useCallback, useEffect } from 'react';

import { useProjectContext } from '@/lib/project/project-context';
import { useUrlSearch } from '@/lib/navigation/url-params';
import { projectSwitchPathname, workspaceSwitchPathname } from '@/lib/navigation/app-routes';
import {
  PROJECT_PARAM,
  projectDestination,
  workspaceDestination,
} from '@/lib/navigation/project-destination';

export function useCanonicalProjectUrl(enabled: boolean) {
  const router = useNavigate();
  const pathname = useLocation().pathname;
  const searchParams = useUrlSearch();
  const { activeProjectId } = useProjectContext();

  useEffect(() => {
    if (!enabled || !pathname || !activeProjectId || searchParams?.has(PROJECT_PARAM)) return;
    router(
      `${projectDestination(pathname, searchParams, activeProjectId)}${window.location.hash}`,
      {
        replace: true,
        preventScrollReset: true,
      },
    );
  }, [activeProjectId, enabled, pathname, router, searchParams]);
}

const PROJECT_NEUTRAL_PARAMS = new Set([
  'tab',
  'view',
  'range',
  'granularity',
  'compare',
  'engine',
  'status',
  'sort',
  'section',
  'severity',
  'category',
  'rule',
  'page_kind',
]);

function projectSwitchParams(search: URLSearchParams | null): URLSearchParams {
  const kept = new URLSearchParams();
  for (const [key, value] of search ?? []) {
    if (PROJECT_NEUTRAL_PARAMS.has(key)) kept.append(key, value);
  }
  return kept;
}

export type SelectProjectOptions = {
  destination?: string;
  replace?: boolean;
};

export function useSelectProject() {
  const router = useNavigate();
  const pathname = useLocation().pathname;
  const searchParams = useUrlSearch();
  const { activeProjectId, setActiveProjectId } = useProjectContext();

  return useCallback(
    (projectId: string, options: SelectProjectOptions = {}) => {
      const { destination, replace = false } = options;
      setActiveProjectId(projectId);
      const switching = projectId !== activeProjectId;
      const landing = destination ?? (switching ? projectSwitchPathname(pathname) : pathname);
      const target = projectDestination(
        landing,
        switching ? projectSwitchParams(searchParams) : searchParams,
        projectId,
      );
      const urlAlreadyNamesIt = searchParams?.get(PROJECT_PARAM) === projectId;
      const samePage = landing === pathname;
      if (urlAlreadyNamesIt && samePage && !replace) return;
      if (replace || (samePage && projectId === activeProjectId)) {
        router(target, { replace: true, preventScrollReset: true });
      } else {
        router(target);
      }
    },
    [activeProjectId, pathname, router, searchParams, setActiveProjectId],
  );
}

export function useSelectWorkspace() {
  const router = useNavigate();
  const pathname = useLocation().pathname;
  const searchParams = useUrlSearch();
  const { activeWorkspaceId, setActiveWorkspaceId } = useProjectContext();

  return useCallback(
    (workspaceId: string, destination?: string) => {
      const switching = workspaceId !== activeWorkspaceId;
      if (!switching && (destination === undefined || destination === pathname)) return;
      setActiveWorkspaceId(workspaceId);
      const landing = destination ?? (switching ? workspaceSwitchPathname(pathname) : pathname);
      const params =
        destination === undefined && switching ? projectSwitchParams(searchParams) : searchParams;
      router(workspaceDestination(landing, params, workspaceId));
    },
    [activeWorkspaceId, pathname, router, searchParams, setActiveWorkspaceId],
  );
}
