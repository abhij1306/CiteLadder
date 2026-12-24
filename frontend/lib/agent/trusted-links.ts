import { useMemo } from 'react';

import type { AgentWebSource } from '@/lib/api/agent';
import { linkHost, type TrustedLinks } from '@/lib/markdown/safe-url';
import { useOptionalProjectContext } from '@/lib/project/project-scope';

const NO_SOURCES: readonly AgentWebSource[] = [];

export function useAgentTrustedLinks(
  sources: readonly AgentWebSource[] = NO_SOURCES,
): TrustedLinks {
  const project = useOptionalProjectContext()?.activeProject ?? null;
  return useMemo(() => {
    const candidates = [
      globalThis.location?.hostname ?? '',
      project?.website_url ?? '',
      ...(project?.owned_domains ?? []),
    ];
    return {
      hosts: [...new Set(candidates.flatMap((value) => linkHost(value) ?? []))],
      urls: sources.map((source) => source.url),
    };
  }, [project, sources]);
}
