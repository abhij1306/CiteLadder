import { useQuery } from '@tanstack/react-query';
import { Absence } from '@/components/ui/absence';
import {
  QueryItem,
  RailItem,
  RailLine,
  RailList,
  RailRank,
  RailSection,
} from '@/components/ui/answer-chat';
import { BrandMark } from '@/components/ui/brand-mark';
import { Notice, readErrorProps, type RetryableRead } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { FactList } from '@/components/ui/facts';
import { YouTag } from '@/components/ui/table';
import { Text } from '@/components/ui/typography';
import type { ExecutionEvidence, VisibilityExecutionEvidence } from '@citeladder/contracts';
import { visibilityQueries } from '@/lib/api/visibility-queries';
import { EVIDENCE_LIMIT } from '@/lib/config/operational';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { citationMix, type AnswerBrand } from '@/lib/runs/answer-transcript';

export function BrandsRail({ brands }: Readonly<{ brands: readonly AnswerBrand[] }>) {
  return (
    <RailSection title="Brands" count={brands.length}>
      {brands.length ? (
        <RailList label="Brands, by first mention">
          {brands.map((brand) => (
            <RailItem key={brand.name}>
              <RailLine>
                <RailRank>
                  {brand.position === null ? (
                    <Absence state="unavailable" label="Position not recorded" />
                  ) : (
                    <>
                      <span className="sr-only">Position </span>
                      {brand.position}
                    </>
                  )}
                </RailRank>
                <BrandMark
                  name={brand.name}
                  logoUrl={brand.logoUrl}
                  websiteUrl={brand.websiteUrl}
                />
                <Text variant="body" box="shrink" wrap="truncate">
                  {brand.name}
                </Text>
                {brand.you ? <YouTag /> : null}
              </RailLine>
            </RailItem>
          ))}
        </RailList>
      ) : (
        <Text as="p" variant="caption">
          No tracked brand appeared in this answer.
        </Text>
      )}
    </RailSection>
  );
}

export function CitationsRail({
  citations,
}: Readonly<{ citations: ExecutionEvidence['citations'] }>) {
  if (!citations.length) return null;
  const mix = citationMix(citations);
  return (
    <RailSection title="Citations" count={citations.length}>
      <FactList
        layout="spread"
        label="Citations by type"
        facts={[
          { label: 'Your site', value: mix.owned },
          ...(mix.unintended ? [{ label: 'Your site (unintended)', value: mix.unintended }] : []),
          { label: 'Competitors', value: mix.competitor },
          { label: 'Third-party', value: mix.third_party },
        ]}
      />
    </RailSection>
  );
}

type FanoutRead =
  | { kind: 'loading' }
  | { kind: 'failed'; read: RetryableRead }
  | { kind: 'found'; item: VisibilityExecutionEvidence }
  | { kind: 'missing' };

function useAnswerFanout(evidence: ExecutionEvidence, promptId: string | undefined): FanoutRead {
  const { workspaceId, projectId } = useProjectScope();
  const read = useQuery(
    visibilityQueries.evidence(
      { workspaceId, projectId },
      {
        audit_id: evidence.audit_id,
        engine: evidence.logical_engine,
        prompt_id: promptId,
        limit: EVIDENCE_LIMIT,
      },
    ),
  );
  if (read.isError && !read.data) return { kind: 'failed', read };
  if (read.isPending) return { kind: 'loading' };
  const item = read.data.items.find((entry) => entry.task_id === evidence.id);
  return item ? { kind: 'found', item } : { kind: 'missing' };
}

const searchCount = (count: number) => (count === 1 ? '1 search' : `${count} searches`);

function withheld(count: number): string {
  return `${searchCount(count)} ran; the engine did not expose their wording.`;
}

function unread(count: number): string {
  return `${searchCount(count)} ran; their wording is unavailable.`;
}

function FanoutBody({
  read,
  evidence,
}: Readonly<{ read: FanoutRead; evidence: ExecutionEvidence }>) {
  if (read.kind === 'loading') return <Skeleton lines={2} />;
  if (read.kind === 'failed')
    return (
      <Notice
        kind="read"
        {...readErrorProps(read.read)}
        title="Couldn't load this answer's searches"
        fallback="The request failed or timed out."
      />
    );
  if (read.kind === 'missing')
    return evidence.search_query_count > 0 ? (
      <Text as="p" variant="caption">
        {unread(evidence.search_query_count)}
      </Text>
    ) : (
      <Text as="p" variant="caption">
        Query fan-outs are unavailable for this answer.
      </Text>
    );
  const { item } = read;
  switch (item.state) {
    case 'queries_available': {
      const queries = item.search_events.filter((event) => event.query.trim());
      return (
        <RailList label="Searches the engine ran" dense>
          {queries.map((event) => (
            <QueryItem key={event.sequence}>{event.query}</QueryItem>
          ))}
        </RailList>
      );
    }
    case 'no_search':
      return (
        <Text as="p" variant="caption">
          The engine ran no searches for this answer.
        </Text>
      );
    case 'count_only':
    case 'no_exposed_queries':
      return (
        <Text as="p" variant="caption">
          {withheld(item.search_query_count)}
        </Text>
      );
    case 'unavailable':
      return (
        <Text as="p" variant="caption">
          Query fan-outs are unavailable for this answer.
        </Text>
      );
    default: {
      const unreachable: never = item.state;
      return unreachable;
    }
  }
}

export function FanoutRail({
  evidence,
  promptId,
}: Readonly<{ evidence: ExecutionEvidence; promptId?: string }>) {
  const read = useAnswerFanout(evidence, promptId);
  return (
    <RailSection title="Query fan-outs">
      <FanoutBody read={read} evidence={evidence} />
    </RailSection>
  );
}
