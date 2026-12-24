import { useState, type ReactNode } from 'react';

import { JoinMark, Joined } from '@/components/ui/joined';
import { Checkbox } from '@/components/ui/checkbox';
import { ClampText } from '@/components/ui/clamp-text';
import { EngineLabel, EngineStack } from '@/components/ui/engine-mark';
import { Input } from '@/components/ui/input';
import { Columns, Inline } from '@/components/ui/layout';
import { Select } from '@/components/ui/select';
import { SettingRow } from '@/components/ui/setting-row';
import { Text } from '@/components/ui/typography';
import { mainPromptSet } from '@/lib/prompts/prompt-sets';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { toggleMarket } from '@/lib/runs/launch';
import { useConfiguredEngines } from '@/lib/runs/use-configured-engines';
import type {
  AuditSchedule,
  AuditScheduleCadence,
  LogicalEngine,
  PromptSet,
} from '@citeladder/contracts';
import { auditScheduleCadenceSchema } from '@citeladder/contracts';
import type { ProjectMarket } from '@citeladder/contracts/markets';

const CADENCE_LABELS: Record<AuditScheduleCadence, string> = {
  one_time: 'One time',
  every_n_minutes: 'Every N minutes',
  hourly: 'Hourly',
  daily: 'Daily',
  weekly: 'Weekly',
  monthly: 'Monthly',
};

const SCOPE_LABELS: Record<AuditSchedule['audit_scope'], string> = {
  brand: 'Brand visibility',
  commerce: 'Commerce AI Shelf',
  probe: 'Market probe',
  rank: 'Rank tracking',
};
const CREATE_SCOPES = ['brand', 'commerce'] as const;

export const ownedByFeature = (scope: AuditSchedule['audit_scope']): scope is 'probe' | 'rank' =>
  scope === 'probe' || scope === 'rank';

type SchedulePlan = Pick<
  AuditSchedule,
  'prompt_set_id' | 'audit_scope' | 'cadence' | 'interval_minutes' | 'engines' | 'market_ids'
>;

const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

function startingPlan(promptSets: readonly PromptSet[]): SchedulePlan & { timezone: string } {
  return {
    prompt_set_id: mainPromptSet(promptSets)?.id ?? '',
    audit_scope: 'brand',
    cadence: 'weekly',
    interval_minutes: 60,
    engines: ['chatgpt'],
    market_ids: [null],
    timezone: localTimeZone(),
  };
}

export function useScheduleDraft(promptSets: readonly PromptSet[], initial?: AuditSchedule) {
  const { workspaceId } = useProjectScope();
  // Only engines with a tested connection can run; until someone picks, the first of them.
  const { configuredEngines, enginesReady, catalog } = useConfiguredEngines(true, workspaceId);
  const [start] = useState(() => initial ?? startingPlan(promptSets));
  const [promptSetId, setPromptSetId] = useState(start.prompt_set_id);
  const [auditScope, setAuditScope] = useState(start.audit_scope);
  const [cadence, setCadence] = useState(start.cadence);
  const [intervalMinutes, setIntervalMinutes] = useState(String(start.interval_minutes ?? 60));
  const [picked, setPicked] = useState<LogicalEngine[] | null>(initial ? initial.engines : null);
  const engines = (picked ?? configuredEngines.slice(0, 1)).filter(
    (engine) => initial || configuredEngines.includes(engine),
  );
  const setEngines = (update: (current: LogicalEngine[]) => LogicalEngine[]) =>
    setPicked(update(engines));
  const [marketIds, setMarketIds] = useState(start.market_ids);
  const plan: SchedulePlan = {
    prompt_set_id: promptSetId,
    audit_scope: auditScope,
    cadence,
    interval_minutes: cadence === 'every_n_minutes' ? Number(intervalMinutes) : null,
    engines,
    market_ids: marketIds,
  };
  const { audit_scope: scope, ...rest } = plan;
  return {
    plan,
    intervalMinutes,
    configuredEngines,
    enginesReady,
    request: {
      ...rest,
      ...(ownedByFeature(scope) ? {} : { audit_scope: scope }),
      timezone: start.timezone,
    },
    ready:
      catalog.order.length > 0 &&
      Boolean(promptSetId) &&
      engines.length > 0 &&
      marketIds.length > 0,
    set: {
      promptSetId: setPromptSetId,
      auditScope: setAuditScope,
      cadence: setCadence,
      intervalMinutes: setIntervalMinutes,
      engines: setEngines,
      marketIds: setMarketIds,
    },
  };
}

type ScheduleDraft = ReturnType<typeof useScheduleDraft>;

function FormRow({
  label,
  width = 'narrow',
  children,
}: Readonly<{ label: string; width?: 'narrow' | 'wide' | 'choices'; children: ReactNode }>) {
  return <SettingRow label={label} width={width} control={children} />;
}

export function ScheduleFields({
  draft: { plan, intervalMinutes, configuredEngines, enginesReady, set },
  promptSets,
  markets,
}: Readonly<{
  draft: ScheduleDraft;
  promptSets: readonly PromptSet[];
  markets: readonly ProjectMarket[];
}>) {
  const choices = [
    ...configuredEngines,
    ...plan.engines.filter((engine) => !configuredEngines.includes(engine)),
  ];
  return (
    <>
      <FormRow label="Prompt set">
        <Select
          ariaLabel="Prompt set"
          placeholder="Choose a prompt set"
          value={plan.prompt_set_id}
          onValueChange={set.promptSetId}
          options={promptSets.map((promptSet) => ({ value: promptSet.id, label: promptSet.name }))}
        />
      </FormRow>
      {ownedByFeature(plan.audit_scope) ? null : (
        <FormRow label="Measurement scope">
          <Select
            ariaLabel="Measurement scope"
            value={plan.audit_scope}
            onValueChange={set.auditScope}
            options={CREATE_SCOPES.map((value) => ({ value, label: SCOPE_LABELS[value] }))}
          />
        </FormRow>
      )}
      <FormRow label="Cadence">
        <Select
          ariaLabel="Cadence"
          value={plan.cadence}
          onValueChange={set.cadence}
          options={auditScheduleCadenceSchema.options.map((value) => ({
            value,
            label: CADENCE_LABELS[value],
          }))}
        />
      </FormRow>
      {plan.cadence === 'every_n_minutes' ? (
        <FormRow label="Minutes">
          <Input
            aria-label="Minutes"
            min="5"
            type="number"
            value={intervalMinutes}
            onChange={(event) => set.intervalMinutes(event.target.value)}
          />
        </FormRow>
      ) : null}
      <FormRow label="Engines" width="choices">
        <Columns as="fieldset" aria-label="Engines" template="choices" gap="choices">
          {enginesReady && choices.length === 0 ? (
            <Text variant="body" as="p">
              No configured engines. Connect a provider in Settings, Providers to schedule an audit.
            </Text>
          ) : (
            choices.map((engine) => (
              <Checkbox
                key={engine}
                label={<EngineLabel engine={engine} among={choices} />}
                checked={plan.engines.includes(engine)}
                onCheckedChange={() =>
                  set.engines((current) =>
                    current.includes(engine)
                      ? current.filter((value) => value !== engine)
                      : [...current, engine],
                  )
                }
              />
            ))
          )}
        </Columns>
      </FormRow>
      {markets.length < 2 ? null : (
        <FormRow label="Markets" width="wide">
          <Inline as="fieldset" aria-label="Markets" wrap>
            {markets.map((market) => (
              <Checkbox
                key={market.id ?? 'default'}
                label={market.label}
                checked={plan.market_ids.includes(market.id)}
                onCheckedChange={() => set.marketIds((current) => toggleMarket(current, market.id))}
              />
            ))}
          </Inline>
        </FormRow>
      )}
    </>
  );
}

const cadenceLabel = (plan: SchedulePlan) =>
  plan.cadence === 'every_n_minutes' && plan.interval_minutes
    ? `Every ${plan.interval_minutes} minutes`
    : CADENCE_LABELS[plan.cadence];

function marketSummary(plan: SchedulePlan, markets: readonly ProjectMarket[]): string {
  const labels = plan.market_ids.map(
    (id) => markets.find((market) => market.id === id)?.label ?? 'Removed market',
  );
  return labels.join(', ');
}

export function ScheduleLine({
  plan,
  promptSets,
  markets,
  wrap = false,
}: Readonly<{
  plan: SchedulePlan;
  promptSets: readonly PromptSet[];
  markets: readonly ProjectMarket[];
  wrap?: boolean;
}>) {
  const promptSet =
    promptSets.find((set) => set.id === plan.prompt_set_id)?.name ?? 'Removed prompt set';
  const line = (
    <>
      <Text variant="label">{cadenceLabel(plan)}</Text>
      <JoinMark />
      <Joined parts={[promptSet, SCOPE_LABELS[plan.audit_scope]]} />
      <JoinMark />
      <EngineStack engines={plan.engines} />
      {markets.length < 2 ? null : (
        <>
          <JoinMark />
          {marketSummary(plan, markets)}
        </>
      )}
    </>
  );
  return wrap ? (
    <Text as="p" variant="body" wrap="words">
      {line}
    </Text>
  ) : (
    <ClampText phoneWrap text="body">
      {line}
    </ClampText>
  );
}
