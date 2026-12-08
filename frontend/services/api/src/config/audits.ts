import runtime from './audits.json' with { type: 'json' };
import visibilityRuntime from './visibility.json' with { type: 'json' };
import { compareText } from '../text-order.ts';
import { providers, dataforseo } from './providers.ts';
import { ConfigError } from './config-error.ts';

export const selectableEngines = providers.catalog
  .filter((entry) => entry.adapter_shipped && Object.hasOwn(providers.routes, entry.key))
  .map((entry) => entry.key)
  .sort(compareText);
const unpoliced = selectableEngines.filter(
  (engine) => !Object.hasOwn(runtime.route_policies, engine),
);
if (unpoliced.length)
  throw new ConfigError(`Selectable engines lack an audit route policy: ${unpoliced.join(', ')}`);
export const audits = {
  ...runtime,
  analysis: { ...runtime.analysis },
  constants: { ...runtime.constants },
  selectable_engines: selectableEngines,
  route_policies: Object.fromEntries(
    Object.entries(runtime.route_policies).map(([engine, execution]) => {
      const route = providers.routes[engine as keyof typeof providers.routes];
      if (!route) throw new ConfigError(`Audit engine ${engine} has no provider route`);
      return [
        engine,
        {
          ...execution,
          reasoning_effort: route.reasoning_effort,
          anthropic_thinking: route.anthropic_thinking,
          reasoning_pinnable: route.reasoning_pinnable,
          representative_status: route.representative_status,
        },
      ];
    }),
  ),
};
export const visibility = {
  ...visibilityRuntime,
  dashboard_audit_statuses: [
    audits.constants.audit_status_completed,
    audits.constants.audit_status_partially_completed,
  ],
  in_flight_audit_statuses: audits.constants.audit_active_statuses.filter(
    (status) => status !== audits.constants.audit_status_draft,
  ),
  overview_present_outcome: dataforseo.surface.outcome_ai_overview_present,
  successful_outcomes: dataforseo.surface.successful_outcomes,
};
