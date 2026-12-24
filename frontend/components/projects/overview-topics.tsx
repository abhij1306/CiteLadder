import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import type { UseQueryResult } from '@tanstack/react-query';

import type { VisibilityTopics } from '@citeladder/contracts/visibility-topics';

import { DisplayTime } from '@/components/ui/display-time';
import { Stack } from '@/components/ui/layout';
import { MeterRow } from '@/components/ui/meter';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { Section, SectionContent, SectionHeader, SectionTitle } from '@/components/ui/section';
import { Absence } from '@/components/ui/absence';
import { StateBlock } from '@/components/ui/state-block';
import { Text } from '@/components/ui/typography';
import { percentText } from '@/lib/format';
import { isNotMeasured } from '@/lib/api/visibility-queries';

function rankedTopics(topics: VisibilityTopics) {
  return topics.items
    .flatMap((row) =>
      row.kind === 'measured' && row.visibility_rate !== null
        ? [{ id: row.topic_id, name: row.name, rate: row.visibility_rate }]
        : [],
    )
    .sort((a, b) => b.rate - a.rate || a.name.localeCompare(b.name));
}

const NONE_MEASURED = <StateBlock kind="empty" inline message="No topic measured yet." />;

function TopicRows({ topics }: Readonly<{ topics: UseQueryResult<VisibilityTopics> }>) {
  if (topics.isError && isNotMeasured(topics.error)) return NONE_MEASURED;
  if (isUnread(topics))
    return (
      <Notice
        kind="read"
        title="Couldn't load topics"
        {...readErrorProps(topics)}
        fallback="Topic visibility could not be loaded."
      />
    );
  if (topics.data === undefined)
    return <StateBlock kind="loading" label="Loading topics" shape={{ kind: 'facts', rows: 5 }} />;
  const rows = rankedTopics(topics.data);
  if (!rows.length)
    return topics.data.items.some((row) => row.kind === 'measured') ? (
      <Absence state="unavailable" />
    ) : (
      NONE_MEASURED
    );
  return (
    <>
      <StaleNotice read={topics} subject="topics" />
      <Stack as="ul" aria-label="AI visibility by topic" gap="group">
        {rows.map((row) => (
          <li key={row.id}>
            <MeterRow
              wide
              name={row.name}
              figure={percentText(row.rate)}
              value={row.rate * 100}
              label={`${row.name} visibility`}
              tone="accent"
            />
          </li>
        ))}
      </Stack>
    </>
  );
}

export function OverviewTopics({
  topics,
  measuredAt,
}: Readonly<{ topics: UseQueryResult<VisibilityTopics>; measuredAt: string | null }>) {
  return (
    <Section aria-labelledby="overview-topics">
      <SectionHeader
        actions={
          measuredAt ? (
            <Text variant="caption">
              <DisplayTime value={measuredAt} dateOnly /> run · Insights
            </Text>
          ) : undefined
        }
      >
        <SectionTitle id="overview-topics">AI visibility by topic</SectionTitle>
      </SectionHeader>
      <SectionContent>
        <TopicRows topics={topics} />
      </SectionContent>
    </Section>
  );
}
