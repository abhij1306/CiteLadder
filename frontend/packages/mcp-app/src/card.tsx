import type { ReactNode } from 'react';
import { z } from 'zod';
import { mcpUnavailableSchema, type AnalyticsSelection } from '@citeladder/contracts/mcp-app';
import { Button } from '@/components/ui/button';
import { Columns, Inline, Stack } from '@/components/ui/layout';
import { Text } from '@/components/ui/typography';

export function scopeLabel(selection: AnalyticsSelection) {
  const parts = [
    selection.engine,
    selection.cohort === 'core' ? null : `${selection.cohort} prompts`,
  ];
  return parts.filter(Boolean).join(' · ');
}

export type CardLink = Readonly<{ href: string; open: (url: string) => void }>;

export function Card({
  title,
  meta,
  link,
  children,
}: Readonly<{ title: string; meta?: string; link?: CardLink; children: ReactNode }>) {
  return (
    <Stack as="main" gap="loose" inset>
      <Inline gap="item" align="baseline" wrap>
        <Text as="h1" variant="heading">
          {title}
        </Text>
        {meta && <Text variant="caption">{meta}</Text>}
      </Inline>
      {children}
      {link && (
        <div>
          <Button asChild variant="secondary">
            <a
              href={link.href}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => {
                event.preventDefault();
                link.open(link.href);
              }}
            >
              Open in CiteLadder
            </a>
          </Button>
        </div>
      )}
    </Stack>
  );
}

export function Figures({
  items,
}: Readonly<{ items: readonly { label: string; value: ReactNode }[] }>) {
  return (
    <Columns as="dl" template="two" gap="loose">
      {items.map((item) => (
        <Stack key={item.label} gap="tight">
          <Text as="dt" variant="description">
            {item.label}
          </Text>
          <Text as="dd" variant="figure">
            {item.value}
          </Text>
        </Stack>
      ))}
    </Columns>
  );
}

export function Note({
  children,
  alert = false,
}: Readonly<{ children: ReactNode; alert?: boolean }>) {
  return (
    <Text as="p" variant="description" role={alert ? 'alert' : undefined}>
      {children}
    </Text>
  );
}

const missing = mcpUnavailableSchema.extend({
  reason: z.enum(['no_completed_run', 'metrics_pending', 'no_measured_runs', 'no_site_snapshot']),
});
const missingText = {
  no_completed_run:
    'No completed measurement yet. Run a measurement in CiteLadder, then ask again.',
  metrics_pending:
    'The latest measurement has finished and its results are still being prepared. Check back shortly.',
  no_measured_runs: 'No measured runs in this window.',
  no_site_snapshot: 'No Site Health crawl yet. Start a crawl in CiteLadder, then ask again.',
} as const satisfies Record<z.infer<typeof missing>['reason'], string>;

export function Unavailable({
  evidence,
  subject,
}: Readonly<{ evidence: unknown; subject: string }>) {
  const parsed = missing.safeParse(evidence);
  return parsed.success ? (
    <Note>{missingText[parsed.data.reason]}</Note>
  ) : (
    <Note alert>{subject} evidence is unavailable. Ask again, or open it in CiteLadder.</Note>
  );
}
