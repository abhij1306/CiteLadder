import type { ReactNode } from 'react';

import { StatusMark } from '@/components/ui/status-mark';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Inline } from '@/components/ui/layout';
import { SectionStack } from '@/components/ui/section';
import { TableCell, TableRow } from '@/components/ui/table';
import { Text } from '@/components/ui/typography';
import { Sparkles } from '@/lib/icons';
import type { ShortfallRow } from '@/lib/prompts/builder-run';

const SHORT_STATE = {
  short: { label: 'Short', tone: 'warning' },
  empty: { label: 'Empty', tone: 'negative' },
} as const;

export type TopicShortfall = Readonly<{
  rows: readonly ShortfallRow[];
  disabled: boolean;
  onMore: (row: ShortfallRow) => void;
}>;

export function TopicShortfallRows({ rows, disabled, onMore }: TopicShortfall) {
  return rows.map((row) => {
    const state = SHORT_STATE[row.state];
    return (
      <TableRow key={`shortfall-${row.key}`}>
        <TableCell />
        <TableCell>
          <Inline>
            <StatusMark tone={state.tone}>{state.label}</StatusMark>
            <Text variant="body" numeric>
              {row.actual} of {row.target}
            </Text>
            <Button
              variant="quiet"
              onClick={() => onMore(row)}
              disabled={disabled}
              aria-label={`Generate more for ${row.label}`}
            >
              <Icon icon={Sparkles} />
              More
            </Button>
          </Inline>
        </TableCell>
        <TableCell>{row.label}</TableCell>
      </TableRow>
    );
  });
}

export function BuilderReviewStep({
  notices,
  review,
  summary,
}: Readonly<{ notices: ReactNode; review: ReactNode; summary: ReactNode }>) {
  return (
    <SectionStack>
      {notices}
      {review}
      {summary}
    </SectionStack>
  );
}
