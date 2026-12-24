import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Profiler, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import {
  ACTIVE_PROJECT_STORAGE_KEY,
  ACTIVE_WORKSPACE_STORAGE_KEY,
} from '@/lib/project/active-project-storage';
import { mswServer } from '@/test/msw-server';
import { makeProject } from '@/test/fixtures/project';
import { renderWithProviders } from '@/test/render';

let search = new URLSearchParams();
import { queryKeys } from '@/lib/api/query-keys';
import { ProjectProvider, useProjectContext, useProjectSelection } from './project-context';

const WORKSPACE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WORKSPACE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROJECT_1 = '11111111-1111-4111-8111-111111111111';
const PROJECT_2 = '22222222-2222-4222-8222-222222222222';

function workspace(id: string, name: string) {
  return {
    id,
    name,
    role: 'owner',
    capabilities: ['manage_credentials', 'read', 'run', 'write'],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
}

function project(id: string, name: string, workspaceId = WORKSPACE_A) {
  return makeProject({
    id,
    workspace_id: workspaceId,
    name,
    brand_name: name,
    website_url: 'https://example.com',
  });
}

function summary({ id, name, brand_name, website_url }: ReturnType<typeof project>) {
  return { id, name, brand_name, website_url, brand: { logo_url: null } };
}

function served(...projects: ReturnType<typeof project>[]) {
  return [
    http.get('/api/v1/projects', () => HttpResponse.json(projects.map(summary))),
    http.get('/api/v1/projects/:id', ({ params }) => {
      const match = projects.find((item) => item.id === params.id);
      return match
        ? HttpResponse.json(match)
        : HttpResponse.json({ error: { message: 'Project not found' } }, { status: 404 });
    }),
  ];
}

function workspaceList(...ids: string[]) {
  return http.get('/api/v1/workspaces', () =>
    HttpResponse.json((ids.length ? ids : [WORKSPACE_A]).map((id) => workspace(id, `WS ${id}`))),
  );
}

function Harness() {
  const {
    activeProject,
    activeProjectId,
    activeWorkspaceId,
    projects,
    status,
    setActiveProjectId,
  } = useProjectContext();
  return (
    <div>
      <div data-testid="active">{activeProject?.name ?? 'none'}</div>
      <div data-testid="active-id">{activeProjectId ?? 'none'}</div>
      <div data-testid="workspace">{activeWorkspaceId ?? 'none'}</div>
      <div data-testid="count">{projects.length}</div>
      <div data-testid="status">{status}</div>
      {projects.map((item) => (
        <button key={item.id} type="button" onClick={() => setActiveProjectId(item.id)}>
          select {item.name}
        </button>
      ))}
    </div>
  );
}

function RouterProbe({ destination }: Readonly<{ destination: string }>) {
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    navigate(destination);
  }, [destination, navigate]);
  return <output data-testid="location">{location.pathname + location.search}</output>;
}

function renderProvider(destination = `/projects${search.size ? `?${search}` : ''}`) {
  return renderWithProviders(
    <>
      <RouterProbe destination={destination} />
      <ProjectProvider>
        <Harness />
      </ProjectProvider>
    </>,
    { initialEntries: [destination] },
  );
}

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
beforeEach(() => {
  search = new URLSearchParams();
  window.localStorage.clear();
  mswServer.use(workspaceList());
});
afterEach(() => mswServer.resetHandlers());
afterAll(() => mswServer.close());

describe('ProjectProvider', () => {
  it('auto-selects the first project and stamps the workspace header', async () => {
    mswServer.use(...served(project(PROJECT_1, 'Acme'), project(PROJECT_2, 'Globex')));

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('Acme'));
    expect(screen.getByTestId('active-id')).toHaveTextContent(PROJECT_1);
    expect(window.localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY)).toBe(WORKSPACE_A);
  });

  it('scopes the project list request to the resolved workspace', async () => {
    const headers: (string | null)[] = [];
    mswServer.use(
      http.get('/api/v1/projects', ({ request }) => {
        headers.push(request.headers.get('x-workspace-id'));
        return HttpResponse.json([summary(project(PROJECT_1, 'Acme'))]);
      }),
      ...served(project(PROJECT_1, 'Acme')),
    );

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('Acme'));
    expect(headers).toContain(WORKSPACE_A);
  });

  it('resolves a workspace that owns no projects at all', async () => {
    mswServer.use(http.get('/api/v1/projects', () => HttpResponse.json([])));

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('empty'));
    expect(screen.getByTestId('workspace')).toHaveTextContent(WORKSPACE_A);
    expect(window.localStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY)).toBe(WORKSPACE_A);
  });

  it('holds the URL workspace after the canonical replace stops naming it', async () => {
    const headers: (string | null)[] = [];
    mswServer.use(
      workspaceList(WORKSPACE_A, WORKSPACE_B),
      http.get('/api/v1/projects', ({ request }) => {
        const header = request.headers.get('x-workspace-id');
        headers.push(header);
        return HttpResponse.json(
          header === WORKSPACE_B
            ? [project(PROJECT_2, 'Beta', WORKSPACE_B)]
            : [project(PROJECT_1, 'Acme')],
        );
      }),
      http.get('/api/v1/projects/:id', () =>
        HttpResponse.json(project(PROJECT_2, 'Beta', WORKSPACE_B)),
      ),
    );

    search = new URLSearchParams({ workspace: WORKSPACE_B });
    const view = renderProvider();
    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('Beta'));

    search = new URLSearchParams({ project: PROJECT_2 });
    view.rerender(
      <ProjectProvider>
        <Harness />
      </ProjectProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('Beta'));
    expect(screen.getByTestId('workspace')).toHaveTextContent(WORKSPACE_B);
    expect(headers.every((header) => header === WORKSPACE_B)).toBe(true);
  });

  it('reads the view of each project it opens, and nothing for other screens', async () => {
    mswServer.use(...served(project(PROJECT_1, 'Acme'), project(PROJECT_2, 'Globex')));
    const paths: string[] = [];
    const record = ({ request }: { request: Request }) => {
      paths.push(new URL(request.url).pathname);
    };
    mswServer.events.on('request:start', record);

    function OpenGlobex() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate(`/projects?project=${PROJECT_2}`)}>
          open Globex
        </button>
      );
    }
    renderWithProviders(
      <ProjectProvider>
        <Harness />
        <OpenGlobex />
      </ProjectProvider>,
      { initialEntries: ['/projects'] },
    );
    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('Acme'));

    await userEvent.click(screen.getByRole('button', { name: 'open Globex' }));

    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('Globex'));
    mswServer.events.removeListener('request:start', record);
    expect(paths.sort()).toEqual([
      '/api/v1/projects',
      `/api/v1/projects/${PROJECT_1}`,
      `/api/v1/projects/${PROJECT_2}`,
      '/api/v1/workspaces',
    ]);
  });

  it('changes the active project on selection and persists it', async () => {
    mswServer.use(...served(project(PROJECT_1, 'Acme'), project(PROJECT_2, 'Globex')));

    renderProvider();
    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('Acme'));

    await userEvent.click(screen.getByRole('button', { name: 'select Globex' }));

    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('Globex'));
    expect(window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY)).toBe(PROJECT_2);
  });

  it('keeps id-only consumers still when the project list refetches', async () => {
    let listed = [project(PROJECT_1, 'Acme')];
    mswServer.use(
      http.get('/api/v1/projects', () => HttpResponse.json(listed.map(summary))),
      ...served(project(PROJECT_1, 'Acme')),
    );
    let idRenders = 0;
    function IdsOnly() {
      const { activeProjectId } = useProjectSelection();
      return <div data-testid="ids-only">{activeProjectId ?? 'none'}</div>;
    }
    const { queryClient } = renderWithProviders(
      <ProjectProvider>
        <Harness />
        <Profiler id="ids-only" onRender={() => (idRenders += 1)}>
          <IdsOnly />
        </Profiler>
      </ProjectProvider>,
      { initialEntries: ['/projects'] },
    );
    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('Acme'));
    expect(screen.getByTestId('ids-only')).toHaveTextContent(PROJECT_1);
    const settledRenders = idRenders;

    listed = [project(PROJECT_1, 'Acme'), project(PROJECT_2, 'Globex')];
    await queryClient.invalidateQueries({ queryKey: queryKeys.projects.summaries(WORKSPACE_A) });

    await waitFor(() => expect(screen.getByTestId('count')).toHaveTextContent('2'));
    expect(idRenders).toBe(settledRenders);
  });

  it('restores a persisted selection when it still exists', async () => {
    window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, PROJECT_2);
    mswServer.use(...served(project(PROJECT_1, 'Acme'), project(PROJECT_2, 'Globex')));

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('Globex'));
  });

  it('uses an explicit ?project= that the cached list does not contain yet', async () => {
    search = new URLSearchParams({ project: PROJECT_2 });
    mswServer.use(
      http.get('/api/v1/projects', () => HttpResponse.json([project(PROJECT_1, 'Acme')])),
      http.get(`/api/v1/projects/${PROJECT_2}`, () =>
        HttpResponse.json(project(PROJECT_2, 'Globex')),
      ),
    );

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('Globex'));
    expect(screen.getByTestId('active-id')).toHaveTextContent(PROJECT_2);
    expect(screen.getByTestId('status')).toHaveTextContent('ready');
  });

  it('reports an explicit project that is missing or unauthorized as unavailable', async () => {
    search = new URLSearchParams({ project: PROJECT_2 });
    mswServer.use(
      http.get('/api/v1/projects', () => HttpResponse.json([project(PROJECT_1, 'Acme')])),
      http.get(`/api/v1/projects/${PROJECT_2}`, () =>
        HttpResponse.json({ error: { message: 'Project not found' } }, { status: 404 }),
      ),
    );

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('unavailable'));
    expect(screen.getByTestId('active')).toHaveTextContent('none');
  });

  it('rejects a URL naming a project from a different workspace', async () => {
    search = new URLSearchParams({ project: PROJECT_2, workspace: WORKSPACE_B });
    mswServer.use(
      workspaceList(WORKSPACE_A, WORKSPACE_B),
      http.get(`/api/v1/projects/${PROJECT_2}`, () =>
        HttpResponse.json(project(PROJECT_2, 'Globex', WORKSPACE_A)),
      ),
    );

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('unavailable'));
  });

  it('falls back to the first project when a settled list omits a stored one', async () => {
    window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, PROJECT_2);
    mswServer.use(...served(project(PROJECT_1, 'Acme')));

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('Acme'));
    expect(window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY)).toBe(PROJECT_1);
  });

  it('keeps the project open through a failed refresh, and closes it once access is refused', async () => {
    search = new URLSearchParams({ project: PROJECT_1 });
    mswServer.use(...served(project(PROJECT_1, 'Acme')));
    const { queryClient } = renderProvider();
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));

    const answering = async (status: number) => {
      const refused = () => HttpResponse.json({ error: { message: 'No' } }, { status });
      mswServer.use(
        http.get('/api/v1/workspaces', refused),
        http.get('/api/v1/projects', refused),
        http.get('/api/v1/projects/:id', refused),
      );
      await act(() => queryClient.refetchQueries());
    };
    await answering(503);
    expect(queryClient.getQueryState(queryKeys.projects.detail(PROJECT_1))?.status).toBe('error');
    expect(screen.getByTestId('status')).toHaveTextContent('ready');
    expect(screen.getByTestId('active')).toHaveTextContent('Acme');

    await answering(403);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('error'));
  });

  it.each([403, 404])(
    'brings nothing back after the workspace list answered %s',
    async (refusal) => {
      search = new URLSearchParams({ project: PROJECT_1 });
      const listing = (status: number) =>
        http.get('/api/v1/workspaces', () => HttpResponse.json({ error: {} }, { status }));
      mswServer.use(...served(project(PROJECT_1, 'Acme')));
      const { queryClient } = renderProvider();
      await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));
      const figures = queryKeys.projects.commandCenter({
        workspaceId: WORKSPACE_A,
        projectId: PROJECT_1,
      });
      queryClient.setQueryData(figures, { visibility: 72 });

      mswServer.use(listing(503));
      await act(() => queryClient.refetchQueries({ queryKey: queryKeys.workspaces.list() }));
      expect(queryClient.getQueryData(figures)).toEqual({ visibility: 72 });

      mswServer.use(listing(refusal));
      await act(() => queryClient.refetchQueries({ queryKey: queryKeys.workspaces.list() }));
      await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('error'));
      expect(screen.getByTestId('active')).toHaveTextContent('none');
      const down = () => HttpResponse.json({ error: {} }, { status: 503 });
      mswServer.use(
        listing(503),
        http.get('/api/v1/projects', down),
        http.get('/api/v1/projects/:id', down),
      );
      await act(() => queryClient.refetchQueries());
      await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('error'));
      expect(screen.getByTestId('active')).toHaveTextContent('none');
      expect(queryClient.getQueryData(figures)).toBeUndefined();
    },
  );

  it('offers a recoverable error rather than an empty account when a read fails', async () => {
    mswServer.use(
      http.get('/api/v1/workspaces', () => HttpResponse.error()),
      http.get('/api/v1/projects', () => HttpResponse.json([])),
    );

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('error'), {
      timeout: 10_000,
    });
  });

  it('offers retry when the list fails even though a stored project’s view answers', async () => {
    window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, PROJECT_1);
    mswServer.use(
      http.get('/api/v1/projects', () =>
        HttpResponse.json({ error: { message: 'unavailable' } }, { status: 503 }),
      ),
      ...served(project(PROJECT_1, 'Acme')),
    );

    renderProvider();

    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('error'), {
      timeout: 10_000,
    });
  });
});
