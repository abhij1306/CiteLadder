import { useState, type Dispatch, type SetStateAction } from 'react';

import { ProviderKeyRow } from '@/components/providers/provider-key-row';
import { Checkbox } from '@/components/ui/checkbox';
import { EngineBrandMark } from '@/components/ui/engine-mark';
import { Columns, Inline, Stack } from '@/components/ui/layout';
import { PillTabRow, TabPanel, TabStack, TabsRoot } from '@/components/ui/tabs';
import type { LogicalEngine } from '@citeladder/contracts';
import { TRANSPORT_LABELS } from '@/lib/providers/catalog';
import { useEngineCatalog } from '@/lib/providers/engines';
import { engineTabs, toggleEngine, type EngineTab } from '@/lib/runs/launch';

type EngineSelection = Readonly<{
  configuredEngines: LogicalEngine[];
  engines: LogicalEngine[];
  setEngines: Dispatch<SetStateAction<LogicalEngine[]>>;
}>;

const tabLabel = (tab: EngineTab) =>
  tab.transport ? TRANSPORT_LABELS[tab.transport] : 'Direct APIs';

export function EngineTabs({ configuredEngines, engines, setEngines }: EngineSelection) {
  const catalog = useEngineCatalog();
  const tabs = engineTabs({ order: catalog.order, transportOf: catalog.transport });
  const [chosen, setChosen] = useState<string | null>(null);
  const fallback =
    tabs.find((tab) => tab.engines.some((engine) => configuredEngines.includes(engine))) ?? tabs[0];
  if (chosen === null && fallback && configuredEngines.length > 0) setChosen(fallback.key);
  const active = tabs.find((tab) => tab.key === chosen)?.key ?? fallback?.key;
  if (!active) return null;
  return (
    <TabsRoot value={active} onValueChange={setChosen}>
      <Stack gap="workspace">
        <PillTabRow
          ariaLabel="Engine providers"
          items={tabs.map((tab) => ({
            value: tab.key,
            label: tabLabel(tab),
            count: tab.engines.filter((engine) => engines.includes(engine)).length || undefined,
          }))}
        />
        <TabStack>
          {tabs.map((tab) => (
            <TabPanel key={tab.key} value={tab.key} box="stacked" forceMount>
              <EnginePanel
                tab={tab}
                configuredEngines={configuredEngines}
                engines={engines}
                setEngines={setEngines}
              />
            </TabPanel>
          ))}
        </TabStack>
      </Stack>
    </TabsRoot>
  );
}

function EnginePanel({
  tab,
  configuredEngines,
  engines,
  setEngines,
}: EngineSelection & Readonly<{ tab: EngineTab }>) {
  const { label } = useEngineCatalog();
  const ready = (engine: LogicalEngine) => configuredEngines.includes(engine);
  const check = (engine: LogicalEngine) => (
    <Checkbox
      key={engine}
      box="flush"
      label={
        <Inline as="span" inline>
          <EngineBrandMark engine={engine} />
          {label(engine)}
        </Inline>
      }
      checked={engines.includes(engine)}
      disabled={!ready(engine)}
      onCheckedChange={() => setEngines((current) => toggleEngine(current, engine))}
    />
  );
  const [first] = tab.engines;
  if (tab.transport !== null && first)
    return (
      <Stack gap="compact">
        <ProviderKeyRow engine={first} ready={tab.engines.some(ready)} />
        <Columns as="fieldset" aria-label={tabLabel(tab)} template="thirds" gap="item">
          {tab.engines.map(check)}
        </Columns>
      </Stack>
    );
  return (
    <Stack as="fieldset" aria-label={tabLabel(tab)} gap="item">
      {tab.engines.map((engine) => (
        <ProviderKeyRow key={engine} engine={engine} ready={ready(engine)} lead={check(engine)} />
      ))}
    </Stack>
  );
}
