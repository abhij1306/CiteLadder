import { loadConfig, type ServiceConfig } from '../config.ts';
import type { SettingSource } from '../config/settings.ts';
import type { Database } from '../db/database.ts';
import { gatewaySettings } from '../models/gateway.ts';
import { agentSettings } from './config.ts';
import { loadSkillCatalog } from './skills.ts';
import { agentTools } from './tool-adapters.ts';
import { agentAdmission, agentAvailability } from './admission.ts';
import { agentModels } from './models.ts';
import { ModelCalls } from './model-calls.ts';
import { AgentStore } from './store.ts';
import { AgentOutputs } from './outputs.ts';
import { PageSuggestions } from '../page-documents/suggestion-actions.ts';
import { AgentQueue } from './queue.ts';
import { AgentRuntime } from './runtime.ts';
import { readAgentContext } from './context-adapter.ts';
import { attachAgentTarget } from './target-adapter.ts';
import { TurnConnectors } from './connector-tools.ts';

export async function createAgentBindings(
  db: Database,
  env: SettingSource = process.env,
  config?: ServiceConfig,
) {
  const settings = agentSettings(env),
    platform = gatewaySettings(env);
  const catalog = await loadSkillCatalog(settings.skillsDirectory),
    tools = agentTools(db);
  const models = new ModelCalls(db, agentAvailability(platform));
  const store = new AgentStore(db, {
    catalog,
    registryVersion: tools.version,
    context: readAgentContext,
    admission: agentAdmission(settings, platform),
    timeoutSeconds: settings.executionTimeoutSeconds,
    reconcile: (trx, run) => models.reconcile(trx, run),
  });
  let service: ServiceConfig | undefined;
  const runtime = new AgentRuntime(db, {
    catalog,
    tools,
    models,
    attachTarget: attachAgentTarget,
    modelFor: agentModels(platform),
    connectors: (database, input) => TurnConnectors.open(database, { ...input, io: fetch }),
    config: () => (service ??= config ?? loadConfig()),
  });
  return {
    catalog,
    store,
    runtime,
    models,
    settings,
    outputs: new AgentOutputs(db),
    suggestions: new PageSuggestions(db),
    queue: new AgentQueue(db, settings.leaseSeconds),
  };
}
const bindings = new WeakMap<Database, ReturnType<typeof createAgentBindings>>();
export function agentBindings(db: Database) {
  let value = bindings.get(db);
  if (!value) {
    value = createAgentBindings(db);
    bindings.set(db, value);
    value.catch(() => bindings.delete(db));
  }
  return value;
}
