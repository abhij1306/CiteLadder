import { screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';

import { pendingOverviewHandlers } from '@/test/fixtures/overview';
import { makeProject } from '@/test/fixtures/project';
import { mswServer } from '@/test/msw-server';
import { projectScope, renderWithProviders } from '@/test/render';

const project = makeProject();

import { DashboardScreen } from './dashboard-screen';

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => mswServer.resetHandlers());
afterAll(() => mswServer.close());

describe('Overview opening requests', () => {
  it('asks for every channel read while the command center is still loading', async () => {
    const asked: string[] = [];
    mswServer.use(...pendingOverviewHandlers(asked));

    renderWithProviders(<DashboardScreen />, { projectSelection: projectScope(project) });

    await vi.waitFor(() =>
      expect(asked).toEqual(
        expect.arrayContaining([
          'command-center',
          'visibility',
          'visibility/topics',
          'site-health',
          'commerce/overview',
          'performance',
          'ai-traffic/overview',
        ]),
      ),
    );
    expect(screen.queryByRole('heading', { name: 'Top actions' })).not.toBeInTheDocument();
  });
});
