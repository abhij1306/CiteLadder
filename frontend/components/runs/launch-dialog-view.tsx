import { useId } from 'react';

import { ProviderList } from '@/components/providers/provider-list';
import { ACTIONS } from '@/components/ui/actions';
import { Button, IconButton } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { EngineTabs } from '@/components/runs/launch-engine-tabs';
import { Field } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Columns, Inline, Stack } from '@/components/ui/layout';
import { Select } from '@/components/ui/select';
import { Stepper } from '@/components/ui/stepper';
import { Check, X } from '@/lib/icons';
import type { MutationNotice as MutationNoticeData } from '@/lib/api/mutation-notice';
import type { LogicalEngine, Prompt, PromptSet } from '@citeladder/contracts';
import type { ProjectMarket } from '@citeladder/contracts/markets';
import { useEngineCatalog } from '@/lib/providers/engines';
import {
  batchLabel,
  clampRepetitions,
  toggleMarket,
  type RepetitionLimits,
} from '@/lib/runs/launch';
import { Text } from '@/components/ui/typography';
import { Notice, readErrorProps, type RetryableRead } from '@/components/ui/notice';
import { Section, SectionHeader, SectionTitle } from '@/components/ui/section';
import { pluralCount } from '@/lib/format';

type PromptSetsRead = RetryableRead & Readonly<{ status: 'pending' | 'error' | 'success' }>;

type Estimate = {
  execution_count: number;
  prompt_count: number;
  repetition_count: number;
  engine_count: number;
  market_count: number;
};

function PromptSetField({
  promptSets,
  promptSetsRead,
  promptSetId,
  setPromptSetId,
  promptSetLocked,
  promptSelectionLabel,
}: Readonly<{
  promptSets: PromptSet[];
  promptSetsRead: PromptSetsRead;
  promptSetId: string | null;
  setPromptSetId: (id: string) => void;
  promptSetLocked?: boolean;
  promptSelectionLabel?: string;
}>) {
  const locked = Boolean(promptSetLocked) || Boolean(promptSelectionLabel);
  const label =
    promptSelectionLabel ??
    promptSets.find((set) => set.id === promptSetId)?.name ??
    'Commerce Product Visibility';
  return (
    <Field label="Prompt set" required>
      {(props) => {
        if (locked) {
          return (
            <Text as="p" variant="description">
              {label}
            </Text>
          );
        }
        if (promptSetsRead.status === 'error') {
          return (
            <Notice
              kind="read"
              {...readErrorProps(promptSetsRead)}
              title="Couldn't load this project's prompt sets"
              fallback="The request failed or timed out."
            />
          );
        }
        if (promptSetsRead.status === 'success' && !promptSets.length) {
          return (
            <Text as="p" variant="description">
              No prompt set yet. Add prompts on the Prompts screen first.
            </Text>
          );
        }
        return (
          <Select
            {...props}
            value={promptSetId ?? ''}
            onValueChange={setPromptSetId}
            options={promptSets.map((set) => ({
              value: set.id,
              label: promptSetLabel(set),
            }))}
          />
        );
      }}
    </Field>
  );
}

function BatchField({
  batches,
  batchIndex,
  setBatchIndex,
}: Readonly<{
  batches: Prompt[][];
  batchIndex: number | null;
  setBatchIndex: (index: number | null) => void;
}>) {
  if (batches.length < 2 && batchIndex === null) return null;
  const total = batches.reduce((count, batch) => count + batch.length, 0);
  return (
    <Field label="Prompts to run">
      {(props) => (
        <Select
          {...props}
          value={batchIndex === null ? 'all' : String(batchIndex)}
          onValueChange={(value) => setBatchIndex(value === 'all' ? null : Number(value))}
          options={[
            { value: 'all', label: `All ${total} prompts` },
            ...batches.map((batch, index) => ({
              value: String(index),
              label: batchLabel(index, batch),
            })),
          ]}
        />
      )}
    </Field>
  );
}

export function InlineProviderSetup({ onClose }: Readonly<{ onClose: () => void }>) {
  return (
    <Section aria-label="Connect a provider">
      <SectionHeader
        actions={
          <IconButton icon={X} shape="close" label="Close provider setup" onClick={onClose} />
        }
      >
        <SectionTitle level={3}>Connect a provider</SectionTitle>
      </SectionHeader>
      <ProviderList />
    </Section>
  );
}

function MarketsField({
  markets,
  marketIds,
  setMarketIds,
}: Readonly<{
  markets: readonly ProjectMarket[];
  marketIds: (string | null)[];
  setMarketIds: React.Dispatch<React.SetStateAction<(string | null)[]>>;
}>) {
  if (markets.length < 2) return null;
  return (
    <ChoiceRow label="Markets">
      <Inline wrap>
        {markets.map((market) => (
          <ChoiceChip
            key={market.id ?? 'default'}
            selected={marketIds.includes(market.id)}
            onClick={() => setMarketIds((current) => toggleMarket(current, market.id))}
          >
            {market.label}
          </ChoiceChip>
        ))}
      </Inline>
      <Text as="p" variant="caption">
        Each market runs separately. An engine that cannot measure a market is skipped there.
      </Text>
    </ChoiceRow>
  );
}

function ChoiceRow({ label, children }: Readonly<{ label: string; children: React.ReactNode }>) {
  const labelId = useId();
  return (
    <Stack as="fieldset" gap="item" aria-labelledby={labelId}>
      <Text as="span" id={labelId} variant="label">
        {label} *
      </Text>
      {children}
    </Stack>
  );
}

function ChoiceChip({
  selected,
  onClick,
  children,
}: Readonly<{
  selected: boolean;
  onClick: () => void;
  children: React.ReactNode;
}>) {
  return (
    <Button variant="secondary" aria-pressed={selected} onClick={onClick}>
      {selected ? <Icon icon={Check} /> : null}
      {children}
    </Button>
  );
}

function LaunchFooter({
  blocker,
  pending,
  estimate,
  onLaunch,
  onCancel,
}: Readonly<{
  blocker: string | null;
  pending: boolean;
  estimate?: Estimate;
  onLaunch: () => void;
  onCancel: () => void;
}>) {
  const reasonId = useId();
  return (
    <>
      <Stack gap="none" box="fill">
        {estimate && !blocker ? <EstimateNote estimate={estimate} /> : null}
        {blocker ? (
          <Text as="p" id={reasonId} variant="caption">
            {blocker}
          </Text>
        ) : null}
      </Stack>
      <Button variant="quiet" onClick={onCancel}>
        Cancel
      </Button>
      <Button
        pending={pending}
        pendingLabel="Launching…"
        variant="primary"
        onClick={onLaunch}
        disabled={blocker !== null || pending}
        aria-describedby={blocker ? reasonId : undefined}
      >
        {ACTIONS.launchRun.label}
      </Button>
    </>
  );
}

function RepetitionsField({
  repetitions,
  setRepetitions,
  limits,
}: Readonly<{
  repetitions: number;
  setRepetitions: React.Dispatch<React.SetStateAction<number>>;
  limits: RepetitionLimits | null;
}>) {
  return (
    <Field label="Repetitions">
      {(props) => (
        <Stepper
          {...props}
          decreaseLabel="Fewer repetitions"
          increaseLabel="More repetitions"
          min={limits?.audit_repetitions_min ?? 1}
          max={limits?.audit_repetitions_max}
          value={repetitions}
          onValueChange={(value) => setRepetitions(Number(value))}
          onBlur={() => {
            if (limits) setRepetitions((current) => clampRepetitions(current, limits));
          }}
        />
      )}
    </Field>
  );
}

function runMathLabel(estimate: Estimate) {
  return [
    pluralCount(estimate.prompt_count, 'prompt'),
    estimate.repetition_count === 1 ? '1 rep' : `${estimate.repetition_count} reps`,
    pluralCount(estimate.engine_count, 'engine'),
    estimate.market_count > 1 ? pluralCount(estimate.market_count, 'market') : null,
  ]
    .filter((part) => part !== null)
    .join(' × ');
}

function EstimateNote({ estimate }: Readonly<{ estimate: Estimate }>) {
  return (
    <Stack gap="none">
      <Text variant="caption-value">
        {pluralCount(estimate.execution_count, 'total execution')}
      </Text>
      <Text variant="caption">{runMathLabel(estimate)}</Text>
    </Stack>
  );
}

function promptSetLabel(set: Readonly<{ name: string; prompt_count?: number | null }>): string {
  const count = typeof set.prompt_count === 'number' ? ` (${set.prompt_count})` : '';
  return `${set.name}${count}`;
}

export function LaunchDialogView({
  open,
  onOpenChange,
  promptSets,
  promptSetsRead,
  configuredEngines,
  promptSetId,
  setPromptSetId,
  batches,
  batchIndex,
  setBatchIndex,
  engines,
  setEngines,
  repetitions,
  setRepetitions,
  repetitionLimits,
  markets,
  marketIds,
  setMarketIds,
  estimate,
  launchPending,
  launchNotice,
  onLaunch,
  promptSetLocked,
  promptSelectionLabel,
  blocker,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  promptSets: PromptSet[];
  promptSetsRead: PromptSetsRead;
  configuredEngines: LogicalEngine[];
  promptSetId: string | null;
  setPromptSetId: (id: string) => void;
  batches: Prompt[][];
  batchIndex: number | null;
  setBatchIndex: (index: number | null) => void;
  engines: LogicalEngine[];
  setEngines: React.Dispatch<React.SetStateAction<LogicalEngine[]>>;
  repetitions: number;
  setRepetitions: React.Dispatch<React.SetStateAction<number>>;
  repetitionLimits: RepetitionLimits | null;
  markets: readonly ProjectMarket[];
  marketIds: (string | null)[];
  setMarketIds: React.Dispatch<React.SetStateAction<(string | null)[]>>;
  estimate?: Estimate;
  launchPending: boolean;
  launchNotice: MutationNoticeData | null;
  onLaunch: () => void;
  promptSetLocked?: boolean;
  promptSelectionLabel?: string;
  blocker: string | null;
}>) {
  const catalog = useEngineCatalog();
  const labelId = useId();
  const selected = new Set(engines);
  const connected = catalog.order.filter((engine) => configuredEngines.includes(engine));
  const allSelected = connected.length > 0 && connected.every((engine) => selected.has(engine));
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Launch a run"
      description="Configure your prompt set and select AI engines to evaluate."
      width="detail"
      footer={
        <LaunchFooter
          blocker={blocker}
          pending={launchPending}
          estimate={estimate}
          onLaunch={onLaunch}
          onCancel={() => onOpenChange(false)}
        />
      }
    >
      {launchNotice ? <Notice kind="mutation" notice={launchNotice} onRetry={onLaunch} /> : null}
      <Stack gap="compact">
        <Columns template="fields-stepper" gap="workspace" align="start">
          <PromptSetField
            promptSets={promptSets}
            promptSetsRead={promptSetsRead}
            promptSetId={promptSetId}
            setPromptSetId={setPromptSetId}
            promptSetLocked={promptSetLocked}
            promptSelectionLabel={promptSelectionLabel}
          />
          <BatchField batches={batches} batchIndex={batchIndex} setBatchIndex={setBatchIndex} />
          <RepetitionsField
            repetitions={repetitions}
            setRepetitions={setRepetitions}
            limits={repetitionLimits}
          />
        </Columns>
        <Stack as="fieldset" gap="item" aria-labelledby={labelId}>
          <Inline gap="compact" justify="between">
            <Text as="span" id={labelId} variant="label">
              Engines *
            </Text>
            <Button
              variant="quiet"
              disabled={connected.length === 0}
              onClick={() => setEngines(allSelected ? [] : connected)}
            >
              {allSelected ? 'Deselect all' : 'Select all connected'}
            </Button>
          </Inline>
          <EngineTabs
            configuredEngines={configuredEngines}
            engines={engines}
            setEngines={setEngines}
          />
        </Stack>
        <MarketsField markets={markets} marketIds={marketIds} setMarketIds={setMarketIds} />
      </Stack>
    </Dialog>
  );
}
