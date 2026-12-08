import '@/lib/zod-jitless';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { createBrowserRouter, RouterProvider } from 'react-router-dom';

import './app.css';
import { getAppQueryClient } from '@/lib/api/query-client';
import { persistQueryCache, restoreQueryCache } from '@/lib/query-persistence';
import { installClientErrorListeners, releaseId } from '@/lib/client-errors';
import { installInteractionTiming } from '@/lib/interaction-timing';
import { trackPendingLocation } from '@/lib/navigation/pending-location';
import { setUrlStateRouter } from '@/lib/navigation/url-state';
import { readStoredActiveWorkspaceId } from '@/lib/project/active-project-storage';

import { appRoutes } from './router';

function mountApp(): void {
  installClientErrorListeners();
  installInteractionTiming();
  const queryClient = getAppQueryClient();
  const release = releaseId();
  restoreQueryCache(queryClient, release);
  persistQueryCache(queryClient, { release, activeWorkspaceId: readStoredActiveWorkspaceId });
  const router = createBrowserRouter(appRoutes);
  setUrlStateRouter(router);
  trackPendingLocation(router);
  const rootElement = document.getElementById('root');

  if (!rootElement) {
    throw new Error('Vite application root element was not found.');
  }

  createRoot(rootElement).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
}

if (document.documentElement.dataset.browserSupport !== 'unsupported') mountApp();
