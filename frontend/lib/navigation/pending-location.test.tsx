import { act, render, screen } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider, useLocation } from 'react-router-dom';
import { describe, expect, it } from 'vite-plus/test';

import { trackPendingLocation, useShownLocation } from './pending-location';

function Shown() {
  const shown = useShownLocation();
  const committed = useLocation();
  return (
    <output>
      {shown.pathname} over {committed.pathname}
    </output>
  );
}

function setup() {
  let release = () => {};
  const gate = new Promise<null>((resolve) => {
    release = () => resolve(null);
  });
  const router = createMemoryRouter(
    [
      {
        element: (
          <>
            <Shown />
            <Outlet />
          </>
        ),
        children: [
          { path: '/a', element: null },
          {
            path: '/b',
            loader: () => gate,
            element: null,
          },
          { path: '/c', element: null },
        ],
      },
    ],
    { initialEntries: ['/a'] },
  );
  const untrack = trackPendingLocation(router);
  render(<RouterProvider router={router} />);
  return { router, release, untrack };
}

describe('useShownLocation', () => {
  it('shows a destination as soon as its navigation starts and settles on the committed one', async () => {
    const { router, release, untrack } = setup();

    act(() => void router.navigate('/b'));
    expect(screen.getByRole('status')).toHaveTextContent('/b over /a');

    await act(async () => release());
    expect(screen.getByRole('status')).toHaveTextContent('/b over /b');

    await act(() => router.navigate('/c'));
    expect(screen.getByRole('status')).toHaveTextContent('/c over /c');
    untrack();
    router.dispose();
  });
});
