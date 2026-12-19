import { renderHook } from '@testing-library/react';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ReactNode } from 'react';
import { ProjectSelectionProvider } from '@/lib/project/project-scope';
import { testProjectSelection } from '@/test/render';

const navigate = vi.fn();
let pathname = '/projects';
let search = new URLSearchParams();
vi.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname }),
  useNavigate: () => navigate,
  useSearchParams: () => [search, vi.fn()],
}));

const setActiveProjectId = vi.fn();
const setActiveWorkspaceId = vi.fn();

import { useSelectProject, useSelectWorkspace } from './project-switch';

const PROJECT_1 = '11111111-1111-4111-8111-111111111111';
const PROJECT_2 = '22222222-2222-4222-8222-222222222222';
const WORKSPACE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function renderScoped<T>(hook: () => T, activeProjectId: string | null = null) {
  const value = testProjectSelection({ activeProjectId, setActiveProjectId, setActiveWorkspaceId });
  return renderHook(hook, {
    wrapper: ({ children }: Readonly<{ children: ReactNode }>) => (
      <ProjectSelectionProvider value={value}>{children}</ProjectSelectionProvider>
    ),
  });
}

beforeEach(() => {
  navigate.mockClear();
  setActiveProjectId.mockClear();
  pathname = '/projects';
  search = new URLSearchParams();
});

describe('useSelectProject', () => {
  it('pushes one entry for a deliberate switch, so Back returns to the previous project', () => {
    search = new URLSearchParams({ project: PROJECT_1 });
    const { result } = renderScoped(useSelectProject, PROJECT_1);

    act(() => result.current(PROJECT_2));

    expect(setActiveProjectId).toHaveBeenCalledWith(PROJECT_2);
    expect(navigate).toHaveBeenCalledWith(`/projects?project=${PROJECT_2}`);
  });

  it('replaces when it is only filling in an absent parameter', () => {
    const { result } = renderScoped(useSelectProject, PROJECT_1);

    act(() => result.current(PROJECT_1));

    expect(navigate).toHaveBeenCalledWith(`/projects?project=${PROJECT_1}`, {
      replace: true,
      preventScrollReset: true,
    });
  });

  it('adds no history entry for the project already in the URL', () => {
    search = new URLSearchParams({ project: PROJECT_1 });
    const { result } = renderScoped(useSelectProject, PROJECT_1);

    act(() => result.current(PROJECT_1));
    const calls = [...navigate.mock.calls];
    act(() => result.current(PROJECT_2));

    expect([calls, navigate.mock.calls]).toEqual([[], [[`/projects?project=${PROJECT_2}`]]]);
  });

  it('replaces when the entry being left behind is dead', () => {
    search = new URLSearchParams({ project: PROJECT_1 });
    const { result } = renderScoped(useSelectProject, PROJECT_1);

    act(() => result.current(PROJECT_2, { replace: true }));

    expect(navigate).toHaveBeenCalledWith(`/projects?project=${PROJECT_2}`, {
      replace: true,
      preventScrollReset: true,
    });
  });

  it('pushes when the selection also changes page', () => {
    const { result } = renderScoped(useSelectProject, PROJECT_1);

    act(() => result.current(PROJECT_1, { destination: '/settings' }));

    expect(navigate).toHaveBeenCalledWith(`/settings?project=${PROJECT_1}`);
  });

  it('leaves a path that names the outgoing project crawl', () => {
    pathname = '/runs/22222222-2222-4222-8222-222222222222';
    const { result } = renderScoped(useSelectProject, PROJECT_1);

    act(() => result.current(PROJECT_2));

    expect(navigate).toHaveBeenCalledWith(`/runs?project=${PROJECT_2}`);
  });

  it("leaves the outgoing project's prompt for the new project's prompt library", () => {
    pathname = '/prompts/22222222-2222-4222-8222-222222222222';
    const { result } = renderScoped(useSelectProject, PROJECT_1);

    act(() => result.current(PROJECT_2));

    expect(navigate).toHaveBeenCalledWith(`/prompts?project=${PROJECT_2}`);
  });

  it('keeps a path that names no project-owned resource', () => {
    pathname = '/issues';
    search = new URLSearchParams({ section: 'content', sort: 'pages' });
    const { result } = renderScoped(useSelectProject, PROJECT_1);

    act(() => result.current(PROJECT_2));

    expect(navigate).toHaveBeenCalledWith(
      `/issues?section=content&sort=pages&project=${PROJECT_2}`,
    );
  });

  it("drops the outgoing project's record ids and keeps its view", () => {
    pathname = '/visibility';
    search = new URLSearchParams({
      project: PROJECT_1,
      tab: 'sources',
      run: 'run-of-project-1',
      prompt: 'prompt-of-project-1',
    });
    const { result } = renderScoped(useSelectProject, PROJECT_1);

    act(() => result.current(PROJECT_2));

    expect(navigate).toHaveBeenCalledWith(`/visibility?tab=sources&project=${PROJECT_2}`);
  });

  it('keeps record ids when the active project is re-selected', () => {
    pathname = '/issues';
    search = new URLSearchParams({ issue: 'group-1' });
    const { result } = renderScoped(useSelectProject, PROJECT_1);

    act(() => result.current(PROJECT_1));

    expect(navigate).toHaveBeenCalledWith(`/issues?issue=group-1&project=${PROJECT_1}`, {
      replace: true,
      preventScrollReset: true,
    });
  });

  it('keeps a crawl detail path when the ACTIVE project is re-selected', () => {
    pathname = '/runs/22222222-2222-4222-8222-222222222222';
    const { result } = renderScoped(useSelectProject, PROJECT_1);

    act(() => result.current(PROJECT_1));

    expect(navigate).toHaveBeenCalledWith(`${pathname}?project=${PROJECT_1}`, {
      replace: true,
      preventScrollReset: true,
    });
  });

  it('keeps an explicit destination even when leaving a crawl detail path', () => {
    pathname = '/runs/22222222-2222-4222-8222-222222222222';
    const { result } = renderScoped(useSelectProject, PROJECT_1);

    act(() => result.current(PROJECT_2, { destination: '/settings' }));

    expect(navigate).toHaveBeenCalledWith(`/settings?project=${PROJECT_2}`);
  });
});

describe('useSelectWorkspace', () => {
  const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const switchFrom = (path: string, params: Record<string, string> = {}) => {
    pathname = path;
    search = new URLSearchParams(params);
    navigate.mockClear();
    const { result } = renderScoped(useSelectWorkspace);
    act(() => result.current(OTHER));
    return navigate.mock.calls.at(-1)?.[0];
  };

  it('stays on the page, dropping record ids, and lands on Overview from a path no screen owns', () => {
    expect(switchFrom('/insights', { project: PROJECT_1, tab: 'trend', run: 'r1' })).toBe(
      `/insights?tab=trend&workspace=${OTHER}`,
    );
    expect(switchFrom(`/prompts/${PROJECT_2}`)).toBe(`/prompts?workspace=${OTHER}`);
    expect(switchFrom('/settings')).toBe(`/settings?workspace=${OTHER}`);
    expect(switchFrom('/no-such-page')).toBe(`/projects?workspace=${OTHER}`);
    expect(switchFrom(`/prompts/${PROJECT_2}/extra`)).toBe(`/projects?workspace=${OTHER}`);
  });

  it('does nothing when the active workspace is picked again', () => {
    pathname = '/insights';
    const { result } = renderScoped(useSelectWorkspace);
    act(() => result.current(WORKSPACE));
    expect(navigate).not.toHaveBeenCalled();
    act(() => result.current(OTHER));
    expect(navigate).toHaveBeenCalledWith(`/insights?workspace=${OTHER}`);
  });
});
