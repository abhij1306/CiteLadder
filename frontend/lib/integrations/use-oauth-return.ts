import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import { useSetUrlParams, useUrlParam } from '@/lib/navigation/url-params';

export type OAuthReturn = Readonly<{ connected: string | null; error: string | null }>;

export function useOAuthReturn(onConnected?: (client: QueryClient) => unknown): OAuthReturn {
  const connected = useUrlParam('connected');
  const error = useUrlParam('error');
  const setUrlParams = useSetUrlParams();
  const client = useQueryClient();
  const [result] = useState<OAuthReturn>(() => ({ connected, error }));
  const handled = useRef(false);
  useEffect(() => {
    if (handled.current || (!result.connected && !result.error)) return;
    handled.current = true;
    if (result.connected) void onConnected?.(client);
    setUrlParams({ connected: null, error: null, connector: null }, 'replace');
  }, [client, onConnected, result, setUrlParams]);
  return result;
}
