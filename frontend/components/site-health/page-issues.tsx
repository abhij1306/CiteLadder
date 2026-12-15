import type { ReactNode } from 'react';

import { AskAgentLink } from '@/components/agent/ask-agent-link';
import { askAgentPrompt, buildFixPrompt } from '@/lib/site-health/issue-prompts';
import { IssueEvidence } from '@/components/site-health/issue-evidence';
import { IssueSeverityMark } from '@/components/site-health/issue-severity-mark';
import { Tag } from '@/components/ui/tag';
import { CopyButton } from '@/components/ui/copy-button';
import { Inline, Stack } from '@/components/ui/layout';
import { DisclosureList, DisclosureRow } from '@/components/ui/list-row';
import {
  isMetaSuggestionRule,
  type MetaSuggestionRule,
  type PageIssue,
} from '@citeladder/contracts';
import { MetaSuggestionView, SUGGESTION_LABEL } from '@/components/site-health/meta-suggestion';
import { useMetaSuggestions } from '@/components/site-health/use-meta-suggestions';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { dimensionLabel, scoreRoleLabels, severityRank } from '@/lib/site-health/issues';
import { StateBlock } from '@/components/ui/state-block';
import { TitledSection } from '@/components/ui/section';
import { Text } from '@/components/ui/typography';

export function PageIssues({
  issues,
  audited,
  crawlId,
}: Readonly<{
  issues: readonly PageIssue[];
  audited: boolean;
  crawlId: string;
}>) {
  const sorted = [...issues].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  return (
    <TitledSection title="All issues" count={sorted.length}>
      {sorted.length === 0 ? (
        <StateBlock
          kind="empty"
          inline
          message={audited ? 'No issues found.' : 'Audit not finished.'}
        />
      ) : (
        <IssueList issues={sorted} crawlId={crawlId} />
      )}
    </TitledSection>
  );
}

function IssueList({
  issues,
  crawlId,
}: Readonly<{ issues: readonly PageIssue[]; crawlId: string }>) {
  return (
    <DisclosureList>
      {issues.map((issue) => (
        <IssueRow key={issue.occurrence_id} issue={issue}>
          <IssueBody issue={issue} crawlId={crawlId} />
        </IssueRow>
      ))}
    </DisclosureList>
  );
}

function IssueRow({ issue, children }: Readonly<{ issue: PageIssue; children: ReactNode }>) {
  return (
    <DisclosureRow
      title={issue.issue_title}
      meta={
        <>
          <IssueSeverityMark issue={issue} />
          <span>{dimensionLabel(issue.dimension)}</span>
        </>
      }
    >
      {children}
    </DisclosureRow>
  );
}

function SuggestionInline({
  issue,
  crawlId,
  rule,
}: Readonly<{ issue: PageIssue; crawlId: string; rule: MetaSuggestionRule }>) {
  const { workspaceId } = useProjectScope();
  const suggestions = useMetaSuggestions({
    workspaceId,
    crawlId,
    groupId: issue.group_id,
    rule,
    siteUrlIds: [issue.site_url_id],
  });
  return (
    <Stack gap="tight">
      <Text variant="caption-strong">{SUGGESTION_LABEL[suggestions.field]}</Text>
      <MetaSuggestionView
        suggestion={suggestions.suggestion(issue.site_url_id)}
        generating={suggestions.generating(issue.site_url_id)}
        allowed={suggestions.allowed}
        subject={issue.display_url}
        onGenerate={() => suggestions.request({ kind: 'pages', site_url_ids: [issue.site_url_id] })}
      />
    </Stack>
  );
}

function IssueBody({ issue, crawlId }: Readonly<{ issue: PageIssue; crawlId: string }>) {
  const head = { ...issue, title: issue.issue_title, affected_url_count: 1 };
  const scores = scoreRoleLabels(issue.score_roles);
  return (
    <>
      <Remediation issue={issue} />
      <IssueEvidence occurrence={issue} />
      {isMetaSuggestionRule(issue.rule_id) ? (
        <SuggestionInline issue={issue} crawlId={crawlId} rule={issue.rule_id} />
      ) : null}
      {scores.length > 0 ? (
        <Inline as="p" wrap>
          <Text variant="caption">Counts toward</Text>
          {scores.map((score) => (
            <Tag key={score}>{score}</Tag>
          ))}
        </Inline>
      ) : null}
      <Inline wrap>
        <AskAgentLink
          handoff={{
            issueGroup: { crawlId, groupId: issue.group_id, siteUrlId: issue.site_url_id },
            prompt: askAgentPrompt(head, issue.display_url),
            skillId: 'technical_health',
          }}
        />
        <CopyButton value={buildFixPrompt(head)} variant="secondary" box="fit">
          Copy fix prompt
        </CopyButton>
      </Inline>
    </>
  );
}

function Remediation({ issue }: Readonly<{ issue: PageIssue }>) {
  return issue.remediation ? (
    <Text as="p" variant="body" wrap="lines">
      {issue.remediation}
    </Text>
  ) : null;
}
