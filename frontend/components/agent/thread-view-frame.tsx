import type { ReactNode } from 'react';

import type { AgentView } from '@citeladder/contracts/agent-views';
import { Inline, Stack } from '@/components/ui/layout';
import { Notice, readErrorProps, type RetryableRead } from '@/components/ui/notice';
import type { LoadingShape } from '@/components/ui/skeleton-block';
import { SectionStack } from '@/components/ui/section';
import { StateBlock } from '@/components/ui/state-block';
import { TextLink } from '@/components/ui/text-link';
import { Text } from '@/components/ui/typography';
import { httpErrorStatus } from '@/lib/api/errors';

export function isForbidden(error: unknown): boolean {
  return httpErrorStatus(error) === 403;
}

function isGone(error: unknown): boolean {
  return isForbidden(error) || httpErrorStatus(error) === 404;
}

export function ViewFrame({
  title,
  href,
  children,
}: Readonly<{ title: string; href: string; children: ReactNode }>) {
  return (
    <Stack as="figure" gap="compact" aria-label={title} box="shrink">
      {children}
      <Inline as="figcaption" wrap justify="between">
        <Text variant="caption">{title}</Text>
        <TextLink href={href}>Open in app</TextLink>
      </Inline>
    </Stack>
  );
}

export function ViewUnavailable() {
  return (
    <Notice tone="info">
      This view is unavailable: its record was removed or you can no longer read it.
    </Notice>
  );
}

const VISIBILITY_LOADING = {
  subject: 'the selected measurement',
  shape: { kind: 'figures' },
} as const;

const VIEW_LOADING = {
  visibility_trend: VISIBILITY_LOADING,
  visibility_ranking: VISIBILITY_LOADING,
  visibility_sources: VISIBILITY_LOADING,
  site_health_summary: { subject: 'Site health', shape: { kind: 'figures' } },
  ai_traffic_overview: { subject: 'AI traffic', shape: { kind: 'figures' } },
  keyword_research_rows: { subject: 'the saved rows', shape: { kind: 'table' } },
} as const satisfies Record<AgentView['kind'], { subject: string; shape: LoadingShape }>;

function ViewLoading({ view }: Readonly<{ view: AgentView['kind'] }>) {
  const { subject, shape } = VIEW_LOADING[view];
  return <StateBlock kind="loading" label={`Loading ${subject}…`} shape={shape} />;
}

export function ThreadViewsLoading({ views }: Readonly<{ views: readonly AgentView[] }>) {
  return (
    <SectionStack>
      {views.map((view) => (
        <ViewLoading key={JSON.stringify(view)} view={view.kind} />
      ))}
    </SectionStack>
  );
}

export function ViewRead<T>({
  query,
  view,
  children,
}: Readonly<{
  query: RetryableRead & { data: T | undefined; isPending: boolean };
  view: AgentView['kind'];
  children: (data: T) => ReactNode;
}>) {
  const { subject } = VIEW_LOADING[view];
  if (isGone(query.error)) return <ViewUnavailable />;
  if (query.error)
    return (
      <Notice
        kind="read"
        {...readErrorProps(query)}
        title={`Couldn't load ${subject}`}
        fallback="The request failed or timed out."
      />
    );
  if (query.isPending || query.data === undefined) return <ViewLoading view={view} />;
  return children(query.data);
}
