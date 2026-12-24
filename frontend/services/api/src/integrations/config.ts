import { createHmac } from 'node:crypto';
import { ConfigError, policy, resolveSettingSpec, type SettingSource } from '../config.ts';
import { settingValues } from '../config/settings.ts';
import { createSecretCipher } from './fernet.ts';

export const integrationPolicy = policy.integrations;
export const endpoints = integrationPolicy.transport;
export const codes = integrationPolicy.contracts;
export const ANALYTICS_PROVIDERS = ['gsc', 'ga4', 'bing'] as const;
export const OAUTH_PROVIDERS = [...ANALYTICS_PROVIDERS, 'merchant_center'] as const;
export type IntegrationProvider = (typeof OAUTH_PROVIDERS)[number];
export type IntegrationTransport = 'google_oauth' | 'microsoft_oauth';
export type Dataset = Readonly<{
  dataset: string;
  provider: string;
  api_method: string;
  dimensions: readonly string[];
  metrics: readonly string[];
  window?: boolean;
  window_days?: number;
}>;

export function integrationSettings(env: SettingSource = process.env) {
  const specs = integrationPolicy.settings;
  const settings = settingValues(specs, env);
  if (settings.heartbeat_interval_seconds >= settings.lease_ttl_seconds) {
    throw new ConfigError('Integration heartbeat must be shorter than the lease');
  }
  if (settings.token_refresh_claim_seconds <= settings.sync_request_timeout_seconds) {
    throw new ConfigError('Integration refresh claim must outlive the provider timeout');
  }
  for (const name of [
    'sync_default_window_days',
    'sync_late_data_revision_days',
    'sync_search_console_finality_days',
  ] as const) {
    if (settings[name] > settings.sync_backfill_max_days) {
      throw new ConfigError(`${name} must not exceed sync_backfill_max_days`);
    }
  }
  if (settings.retry_max_delay_seconds < settings.retry_base_delay_seconds) {
    throw new ConfigError('Integration maximum retry delay must cover the base delay');
  }
  if (settings.sync_backfill_queued_bytes >= settings.sync_backfill_stored_bytes_per_day)
    throw new ConfigError('The daily history volume must fit one queued import');
  return settings;
}

type IntegrationSettings = ReturnType<typeof integrationSettings>;

export function pageRows(settings: IntegrationSettings, template: Dataset): number {
  return template.window
    ? Math.min(settings.sync_page_size, settings.sync_max_rows_per_window)
    : settings.sync_page_size;
}

export function rowCap(settings: IntegrationSettings, template: Dataset): number {
  return template.window ? settings.sync_max_rows_per_window : settings.sync_max_rows_per_dataset;
}

export function integrationSecrets(env: SettingSource = process.env) {
  const value = <K extends keyof typeof policy.settings>(name: K) =>
    resolveSettingSpec(policy.settings[name], env);
  return {
    cipher: createSecretCipher(value('encryption_key')),
    frontendUrl: value('frontend_url').replace(/\/$/u, ''),
    // OAuth state signing key, derived so it is independent of the cipher key.
    stateSigningKey: createHmac('sha256', value('encryption_key'))
      .update('integration-oauth-state')
      .digest('hex'),
    stateTtl: resolveSettingSpec(integrationPolicy.state_ttl_seconds, env),
    credentials: {
      google_oauth: {
        id: value('integration_google_client_id'),
        secret: value('integration_google_client_secret'),
      },
      microsoft_oauth: {
        id: value('integration_microsoft_client_id'),
        secret: value('integration_microsoft_client_secret'),
      },
    },
  };
}
