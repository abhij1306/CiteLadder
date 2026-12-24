import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { lazy, useEffect, useState, type ReactNode } from 'react';

import { ANSWER_FORMAT_LABELS } from '@/components/runs/answer-formats';
import { choiceFilter } from '@/components/ui/all-filters';
import { Button } from '@/components/ui/button';
import { ClampText } from '@/components/ui/clamp-text';
import { Dialog } from '@/components/ui/dialog';
import { EngineBrandMark } from '@/components/ui/engine-mark';
import { FilterControls } from '@/components/ui/filter-bar';
import { Icon } from '@/components/ui/icon';
import { Inline } from '@/components/ui/layout';
import { IslandUnavailable, LazyIsland } from '@/components/ui/lazy-island';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';
import { StatusMark } from '@/components/ui/status-mark';
import { Switch } from '@/components/ui/switch';
import { Tag } from '@/components/ui/tag';
import { ProjectLink } from '@/components/ui/project-link';
import { Text } from '@/components/ui/typography';
import type { ExecutionEvidence, ExecutionStatus } from '@citeladder/contracts';
import { Globe, ICONS } from '@/lib/icons';
import { runsQueries } from '@/lib/api/runs';
import { formatCountry } from '@/lib/format-country';
import { answerHighlights } from '@/lib/runs/answer-highlights';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { promptHistoryHref } from '@/lib/prompts/history';
import { useEngineCatalog } from '@/lib/providers/engines';
import { EXECUTION_STATES, executionStatusLabel } from '@/lib/runs/status';
import { usePromptEngineAnswers, type AnswerFilters } from '@/lib/runs/use-prompt-engine-answers';

const loadAnswerEvidence = () => import('@/components/runs/answer-evidence');
const AnswerEvidence = lazy(() =>
  loadAnswerEvidence().then(({ AnswerEvidence }) => ({ default: AnswerEvidence })),
);

export type EvidenceSubject = {
  id: string | null;
  prompt_text?: string;
  prompt_index?: number;
  prompt_id?: string | null;
};

function answerTitle(subject: EvidenceSubject | null): ReactNode {
  if (subject?.prompt_text) return <ClampText>{subject.prompt_text}</ClampText>;
  if (subject?.prompt_index !== undefined) return `Prompt #${subject.prompt_index + 1}`;
  return 'Answer';
}

function AnswerLoading() {
  return <StateBlock kind="loading" label="Loading the answer" shape={{ kind: 'facts' }} />;
}

function flagOf(code: string): string | null {
  const upper = code.trim().toUpperCase();
  if (!/^[A-Z]{2}$/u.test(upper)) return null;
  return String.fromCodePoint(
    ...[...upper].map((letter) => 0x1f1a5 + (letter.codePointAt(0) ?? 0)),
  );
}

function MarketChip({ auditId }: Readonly<{ auditId: string }>) {
  const { workspaceId } = useProjectScope();
  const audit = useQuery(runsQueries.detail(workspaceId, auditId));
  const code = audit.data?.market.country_code;
  if (!code) return null;
  const flag = flagOf(code);
  return (
    <Tag>
      {flag ? <span aria-hidden>{flag}</span> : <Icon icon={Globe} />}
      {formatCountry(code)}
    </Tag>
  );
}

function EngineChip({ engine }: Readonly<{ engine: string }>) {
  const label = useEngineCatalog().label(engine);
  return (
    <Tag>
      <EngineBrandMark engine={engine} />
      {label}
    </Tag>
  );
}

const SENTIMENT_WORDS = {
  positive: 'Positive sentiment',
  neutral: 'Neutral sentiment',
  negative: 'Negative sentiment',
  mixed: 'Mixed sentiment',
} as const;

function SentimentChip({ evidence }: Readonly<{ evidence: ExecutionEvidence }>) {
  const own = evidence.perception.find((entity) => entity.is_brand);
  const label = own?.state === 'classified' ? own.label : null;
  if (!label || label === 'not_assessable') return null;
  return (
    <StatusMark variant="sentiment" value={label}>
      {SENTIMENT_WORDS[label]}
    </StatusMark>
  );
}

function FeatureFlags({ evidence }: Readonly<{ evidence: ExecutionEvidence }>) {
  const { ads, answer_formats: formats } = evidence;
  let adsWord: string | null = null;
  if (ads.applicability === 'applicable')
    adsWord = ads.items.length === 1 ? '1 ad' : `${ads.items.length || 'No'} ads`;
  return (
    <>
      {evidence.search === 'used' ? <Tag>Web search used</Tag> : null}
      {adsWord ? <Tag>{adsWord}</Tag> : null}
      {formats.kind === 'observed'
        ? formats.formats.map((format) => <Tag key={format}>{ANSWER_FORMAT_LABELS[format]}</Tag>)
        : null}
    </>
  );
}

function StatusChip({ status, engine }: Readonly<{ status: ExecutionStatus; engine: string }>) {
  const label = executionStatusLabel(status, useEngineCatalog().label(engine));
  return <StatusMark tone={EXECUTION_STATES[status].badge}>{label}</StatusMark>;
}

function AnswerBody({
  query,
  promptText,
  promptId,
  unavailable,
  attributes,
  highlighted,
}: Readonly<{
  query: UseQueryResult<ExecutionEvidence>;
  promptText: string | null;
  promptId: string | undefined;
  unavailable?: string;
  attributes?: boolean;
  highlighted: boolean;
}>) {
  if (unavailable) return <StateBlock kind="empty" icon={ICONS.runs} heading={unavailable} />;
  if (query.isError)
    return (
      <Notice
        kind="read"
        {...readErrorProps(query)}
        title="Couldn't load this answer's evidence"
        fallback="The request failed or timed out."
      />
    );
  if (!query.data) return <AnswerLoading />;
  return (
    <LazyIsland
      label="answer-evidence"
      defects="surface"
      loading={<AnswerLoading />}
      failed={<IslandUnavailable message="Couldn't load the answer." />}
    >
      <AnswerEvidence
        evidence={query.data}
        promptText={promptText}
        promptId={promptId}
        attributes={attributes}
        highlighted={highlighted}
      />
    </LazyIsland>
  );
}

function AnswerChips({
  evidence,
  engines,
}: Readonly<{
  evidence: ExecutionEvidence | undefined;
  engines: ReturnType<typeof usePromptEngineAnswers>;
}>) {
  if (!evidence) return null;
  const switcher = engines.filters.some((filter) => filter.id === 'engine');
  return (
    <>
      {engines.shown ? (
        <StatusChip status={engines.shown.status} engine={evidence.logical_engine} />
      ) : null}
      {switcher ? null : <EngineChip engine={evidence.logical_engine} />}
      <MarketChip auditId={evidence.audit_id} />
      <SentimentChip evidence={evidence} />
      <FeatureFlags evidence={evidence} />
    </>
  );
}

function AnswerControls({
  evidence,
  engines,
  promptId,
  highlighted,
  onHighlightedChange,
}: Readonly<{
  evidence: ExecutionEvidence | undefined;
  engines: ReturnType<typeof usePromptEngineAnswers>;
  promptId: string | null | undefined;
  highlighted: boolean;
  onHighlightedChange: (highlighted: boolean) => void;
}>) {
  return (
    <>
      {engines.filters.map((filter) => (
        <FilterControls
          key={filter.id}
          filters={[
            choiceFilter({
              id: filter.id,
              label: filter.label,
              value: filter.value,
              defaultValue: filter.value,
              groups: [{ options: filter.options }],
              onChange: filter.select,
            }),
          ]}
        />
      ))}
      {evidence && answerHighlights(evidence).length ? (
        <Inline as="span" box="fixed">
          <Text variant="description" aria-hidden>
            Highlights
          </Text>
          <Switch checked={highlighted} onCheckedChange={onHighlightedChange} label="Highlights" />
        </Inline>
      ) : null}
      {promptId ? (
        <Button variant="quiet" asChild>
          <ProjectLink href={promptHistoryHref(promptId)}>Prompt history</ProjectLink>
        </Button>
      ) : null}
    </>
  );
}

export function AnswerDialog({
  execution,
  open,
  onOpenChange,
  unavailable,
  attributes,
  filters,
}: Readonly<{
  execution: EvidenceSubject | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  unavailable?: string;
  attributes?: boolean;
  filters?: AnswerFilters;
}>) {
  const { workspaceId } = useProjectScope();
  const engines = usePromptEngineAnswers({
    workspaceId,
    executionId: execution?.id ?? null,
    enabled: open,
    filters,
  });
  const evidenceQuery = useQuery({
    ...runsQueries.execution(workspaceId, engines.activeId),
    enabled: open && engines.activeId !== null,
  });
  const [highlighted, setHighlighted] = useState(true);
  useEffect(() => {
    if (open) void loadAnswerEvidence().catch(() => {});
  }, [open]);
  const evidence = unavailable ? undefined : evidenceQuery.data;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={answerTitle(execution)}
      width="answer"
      toolbar={<AnswerChips evidence={evidence} engines={engines} />}
      actions={
        <AnswerControls
          evidence={evidence}
          engines={engines}
          promptId={execution?.prompt_id}
          highlighted={highlighted}
          onHighlightedChange={setHighlighted}
        />
      }
    >
      <AnswerBody
        query={evidenceQuery}
        promptText={engines.shown?.prompt_text ?? null}
        promptId={execution?.prompt_id ?? undefined}
        unavailable={unavailable}
        attributes={attributes}
        highlighted={highlighted}
      />
    </Dialog>
  );
}
