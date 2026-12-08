import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const sessionRead = vi.hoisted(() => ({ fails: false }));
vi.mock('@/lib/project/bootstrap-loader', () => ({
  bootstrapPrivateRoutes: () => {
    if (sessionRead.fails) throw new Error('session read failed');
    return null;
  },
}));
vi.mock('@/components/auth/auth-routes', () => ({
  LoginRoute: () => <h1>Sign in</h1>,
  RegisterRoute: () => <h1>Register</h1>,
}));
vi.mock('./private-routes', () => ({
  PrivateRouteLayout: () => {
    const [ready, setReady] = useState(false);
    return ready ? <Outlet /> : <button onClick={() => setReady(true)}>Finish session</button>;
  },
  ApplicationRouteLayout: () => (
    <section aria-label="Application shell">
      <Outlet />
    </section>
  ),
}));

beforeEach(() => {
  vi.resetModules();
  sessionRead.fails = false;
});

function renderRouter(router: ReturnType<typeof createMemoryRouter>) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

async function privateRouter() {
  const { appRoutes } = await import('./router');
  return createMemoryRouter(appRoutes, {
    initialEntries: ['/issues?project=11111111-1111-4111-8111-111111111111'],
  });
}

describe('application route recovery', () => {
  it('offers a reload inside the shell when a route chunk fails instead of exposing a stack trace', async () => {
    vi.doMock('@/components/site-health/issues-screen', () =>
      Promise.reject(new Error('private chunk URL failed')),
    );
    const router = await privateRouter();
    renderRouter(router);

    fireEvent.click(await screen.findByRole('button', { name: 'Finish session' }));
    expect(await screen.findByRole('button', { name: 'Reload page' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Application shell' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to Overview' })).toHaveAttribute(
      'href',
      '/projects',
    );
    expect(screen.queryByText(/private chunk URL failed/)).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/issues');
    router.dispose();
  });

  it('shows a failed session read as a page with its main region, a reload and a way to Overview', async () => {
    sessionRead.fails = true;
    const router = await privateRouter();
    renderRouter(router);

    const heading = await screen.findByRole('heading', {
      level: 1,
      name: 'This page could not be opened',
    });
    const main = screen.getByRole('main');
    expect(main).toHaveAttribute('id', 'main');
    expect(within(main).getAllByRole('heading')).toEqual([heading]);
    expect(within(main).getByRole('button', { name: 'Reload page' })).toBeInTheDocument();
    expect(within(main).getByRole('link', { name: 'Go to Overview' })).toHaveAttribute(
      'href',
      '/projects',
    );
    expect(screen.queryByText(/session read failed/)).not.toBeInTheDocument();
    router.dispose();
  });
});
