import { SourceCard } from '@/components/ui/answer-chat';
import { BrandMark } from '@/components/ui/brand-mark';
import { CardRail } from '@/components/ui/card-rail';
import { StateBlock } from '@/components/ui/state-block';
import { StatusMark } from '@/components/ui/status-mark';
import { Tag } from '@/components/ui/tag';
import { siteLogo } from '@/lib/brand/site-logo';
import { Quote } from '@/lib/icons';
import { useNavScope } from '@/lib/project/project-scope';
import type { AnswerSource } from '@/lib/runs/answer-transcript';
import { classificationBadgeValue } from '@/lib/runs/status';
import type { CitationClassification } from '@citeladder/contracts';

const SOURCE_TAG = {
  owned: 'Your site',
  unintended: 'Your site (unintended)',
  competitor: 'Competitor',
  third_party: 'Third-party',
} as const satisfies Record<CitationClassification, string>;

function countWord(source: AnswerSource): string {
  const verb = source.origin === 'text' ? 'Linked' : 'Cited';
  return source.count === 1 ? `${verb} once` : `${verb} ${source.count} times`;
}

export function SourceCards({
  sources,
  active,
}: Readonly<{ sources: readonly AnswerSource[]; active: string | null }>) {
  const { activeProject } = useNavScope();
  if (!sources.length)
    return (
      <StateBlock
        kind="empty"
        headingLevel={3}
        icon={Quote}
        heading="No citations were captured from this response"
      />
    );
  return (
    <CardRail title="Sources" count={sources.length} label="Sources" active={active}>
      {sources.map((source) => (
        <SourceCard
          key={source.key}
          cardKey={source.key}
          href={source.href}
          active={active === source.key}
          you={source.you}
          mark={
            <BrandMark
              name={source.domain || source.url}
              logoUrl={siteLogo(activeProject, source.domain)}
              websiteUrl={source.href}
              placement="inline"
              entity="site"
            />
          }
          domain={source.domain || 'Unknown domain'}
          title={source.title || source.url}
          url={source.url}
          tag={
            <>
              {source.domain ? (
                <StatusMark
                  variant="classification"
                  value={classificationBadgeValue(source.classification)}
                >
                  {SOURCE_TAG[source.classification]}
                </StatusMark>
              ) : (
                <Tag>Unresolved link</Tag>
              )}
              {source.origin === 'text' ? <Tag>In text</Tag> : null}
            </>
          }
          count={countWord(source)}
        />
      ))}
    </CardRail>
  );
}
