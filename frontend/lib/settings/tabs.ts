export const SETTINGS_TABS = [
  { value: 'general', label: 'General' },
  { value: 'alerts', label: 'Alerts' },
  { value: 'providers', label: 'Providers' },
  { value: 'integrations', label: 'Integrations' },
  { value: 'connectors', label: 'Connectors' },
  { value: 'connections', label: 'MCP connections' },
  { value: 'api-keys', label: 'API keys' },
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number]['value'];
