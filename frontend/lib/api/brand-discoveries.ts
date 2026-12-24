import { mutationOptions, queryOptions, type QueryClient } from '@tanstack/react-query';
import { z } from 'zod';

import { type ApiRequestOptions } from './client';
import { expecting } from './request';
import { afterSettled } from './mutation-callbacks';
import { queryKeys } from './query-keys';
import { ONBOARDING_RESEARCH_REQUEST_TIMEOUT_MS } from '@/lib/config/operational';
import type {
  BrandDiscoveryCompleteRequest,
  BrandDiscoveryCreateRequest,
} from '@citeladder/contracts/brand-discovery-requests';
import {
  brandDiscoveryCatalogSchema,
  brandDiscoveryCompleteSchema,
  brandDiscoverySchema,
} from '@citeladder/contracts/visibility';

export type BrandDiscovery = z.infer<typeof brandDiscoverySchema>;

export type DiscoveryProfile = BrandDiscovery['profile'];

export const brandDiscoveriesApi = {
  catalog: async (options?: ApiRequestOptions) =>
    expecting(brandDiscoveryCatalogSchema, 'brandDiscovery.catalog').get(
      '/brand-discovery-catalog',
      options,
    ),
  create: async (
    input: BrandDiscoveryCreateRequest,
    idempotencyKey: string,
    options?: ApiRequestOptions,
  ) =>
    expecting(brandDiscoverySchema, 'brandDiscovery.create').post('/brand-discoveries', input, {
      ...options,
      idempotencyKey,
      retryNetworkFailures: true,
    }),
  get: async (id: string, options?: ApiRequestOptions) =>
    expecting(brandDiscoverySchema, 'brandDiscovery.get').get(`/brand-discoveries/${id}`, options),
  run: async (id: string, options?: ApiRequestOptions) =>
    expecting(brandDiscoverySchema, 'brandDiscovery.run').post(
      `/brand-discoveries/${id}/run`,
      undefined,
      {
        ...options,
        timeoutMs: ONBOARDING_RESEARCH_REQUEST_TIMEOUT_MS,
      },
    ),
  rerun: async (id: string, idempotencyKey: string, options?: ApiRequestOptions) =>
    expecting(brandDiscoverySchema, 'brandDiscovery.rerun').post(
      `/brand-discoveries/${id}/rerun`,
      undefined,
      {
        ...options,
        idempotencyKey,
        retryNetworkFailures: true,
      },
    ),
  complete: async (
    {
      id,
      input,
      idempotencyKey,
    }: { id: string; input: BrandDiscoveryCompleteRequest; idempotencyKey: string },
    options?: ApiRequestOptions,
  ) =>
    expecting(brandDiscoveryCompleteSchema, 'brandDiscovery.complete').post(
      `/brand-discoveries/${id}/complete`,
      input,
      {
        ...options,
        idempotencyKey,
        retryNetworkFailures: true,
      },
    ),
};

export const brandDiscoveryQueries = {
  catalog: (workspaceId: string | null) =>
    queryOptions({
      queryKey: queryKeys.brandDiscovery.catalog(workspaceId),
      queryFn: ({ signal }) => brandDiscoveriesApi.catalog({ signal, workspaceId }),
      staleTime: Number.POSITIVE_INFINITY,
    }),
  detail: (workspaceId: string | null, discoveryId: string) =>
    queryOptions({
      queryKey: queryKeys.brandDiscovery.detail(workspaceId, discoveryId),
      queryFn: ({ signal }) => brandDiscoveriesApi.get(discoveryId, { signal, workspaceId }),
    }),
};

export const refreshBrandDiscovery = (
  client: QueryClient,
  workspaceId: string | null,
  discoveryId: string,
) =>
  client.invalidateQueries({
    queryKey: queryKeys.brandDiscovery.detail(workspaceId, discoveryId),
  });

export const brandDiscoveryMutations = {
  run: () =>
    mutationOptions({
      mutationFn: ({ id, workspace }: { id: string; workspace: string | null }) =>
        brandDiscoveriesApi.run(id, { workspaceId: workspace }),
      onSettled: afterSettled(({ client, variables: { id, workspace } }) =>
        refreshBrandDiscovery(client, workspace, id),
      ),
    }),
};
