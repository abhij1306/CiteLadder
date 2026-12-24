import type { z } from 'zod';
import { strictValidate } from '@citeladder/contracts/validation';
import { apiClient, type ApiRequestOptions } from './client';
import type { ProjectScope } from './query-keys/scope';
import { postStart } from './start-request';

export function expecting<T>(schema: z.ZodType<T>, context: string) {
  const check = async (answer: Promise<unknown>) => strictValidate(schema, await answer, context);
  return {
    get: (path: string, options?: ApiRequestOptions) => check(apiClient.get(path, options)),
    post: (path: string, body: unknown, options?: ApiRequestOptions) =>
      check(apiClient.post(path, body, options)),
    put: (path: string, body: unknown, options?: ApiRequestOptions) =>
      check(apiClient.put(path, body, options)),
    patch: (path: string, body: unknown, options?: ApiRequestOptions) =>
      check(apiClient.patch(path, body, options)),
    delete: (path: string, options?: ApiRequestOptions) => check(apiClient.delete(path, options)),
    start: (path: string, body: unknown, options?: ApiRequestOptions) =>
      check(postStart(path, body, options)),
  };
}

export const scoped = (scope: ProjectScope, signal?: AbortSignal): ApiRequestOptions => ({
  workspaceId: scope.workspaceId,
  ...(signal && { signal }),
});
