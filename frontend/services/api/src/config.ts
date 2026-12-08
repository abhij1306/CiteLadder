/** Service policy and validated environment overrides. */
import { ConfigError } from './config/config-error.ts';
import { executionSettings, executionSpecs, interactiveCapacity } from './config/execution.ts';
import { loadWorkerSettings } from './config/analytics.ts';
import {
  choiceSetting,
  Settings,
  resolveSettingSpec,
  resolveSpec,
  settingSpecSchema,
  settingValues,
  type Env,
  type SettingSource,
  type SettingSpec,
  type SettingValue,
} from './config/settings.ts';
export { ConfigError } from './config/config-error.ts';
export { resolveSettingSpec, type SettingSource } from './config/settings.ts';
import { brandEvidence } from './config/brand-evidence.ts';
import { abuse } from './config/abuse.ts';
import { errors } from './config/errors.ts';
import { compareText } from './text-order.ts';
import agentRuntime from './config/agent-runtime.json' with { type: 'json' };
import modelGateway from './config/model-gateway.json' with { type: 'json' };
import { discovery } from './config/discovery.ts';
import promptLibrary from './config/prompt-library.json' with { type: 'json' };
import api from './config/api.json' with { type: 'json' };
import storage from './config/storage.json' with { type: 'json' };
import searchIntelligence from './config/search-intelligence.json' with { type: 'json' };
import demand from './config/demand.json' with { type: 'json' };
import { audits, visibility, selectableEngines } from './config/audits.ts';
import { providers, dataforseo } from './config/providers.ts';
import costs from './config/costs.json' with { type: 'json' };
import brandIdentity from './config/brand-identity.json' with { type: 'json' };
import workspaceRuntime from './config/workspaces.json' with { type: 'json' };
import authRuntime from './config/auth-runtime.json' with { type: 'json' };
import queue from './config/queue.json' with { type: 'json' };
import publicApi from './config/public-api.json' with { type: 'json' };
import { integrations, traffic, analytics, referrals } from './config/connected-data.ts';
import integrationCredentials from './config/integration-credentials.json' with { type: 'json' };
import { siteHealth, siteHealthRuntime } from './config/site-health.ts';
import { crawlers } from './config/crawlers.ts';
import { crawlLogs } from './config/crawl-logs.ts';
import { validateSiteHealthSettings } from './config/site-health/validation.ts';
import { commerce, commerceShelf } from './config/commerce.ts';
import { auditSchedules } from './config/audit-schedules.ts';
import { crawlSchedules } from './config/crawl-schedules.ts';
import { industryLibrary } from './config/industry-library.ts';
import { opportunities, opportunityDefaults } from './config/opportunity.ts';
import { earnedActions } from './config/earned-actions.ts';
import { actions } from './config/actions.ts';
import { sourcePatterns } from './config/source-patterns.ts';
import { sourcePages, sourcePageVocabulary, urlIdentity } from './config/source-pages.ts';
import { jev, quality, qualityGatesReported, validateJevSettings } from './config/jev.ts';
import { contentDifferentiation } from './config/content-differentiation.ts';
import { contentOptimization } from './config/content-optimization.ts';
import { contentRules } from './config/content-rules.ts';
import { agentContext } from './config/agent-context.ts';
import { projectReads } from './config/projects.ts';
import { agentSkills } from './config/agent-skills.ts';
import { mcp } from './config/mcp.ts';
import { promptGeneration } from './config/prompt-generation.ts';
import { brandPrompts } from './config/brand-prompts.ts';
import { brandLogos } from './config/brand-logos.ts';
import { internalLinks } from './config/internal-links.ts';
import { perception } from './config/perception.ts';
import { alerts } from './config/alerts.ts';
import { rankTracking } from './config/rank-tracking.ts';
import { metaSuggestions } from './config/meta-suggestions.ts';

export const policy = {
  development_env_names: api.development_env_names,
  secret_policy: authRuntime.secret_policy,
  crawlers,
  crawl_logs: crawlLogs,
  task_queue: queue,
  api,
  settings: { ...api.settings, ...integrationCredentials, ...authRuntime.settings },
  integrations,
  dataforseo,
  costs,
  analytics,
  referrals,
  search_intelligence: {
    ...searchIntelligence,
    task_kind: 'search_intelligence_acquisition',
    connection_test_ok: providers.test_status_ok,
  },
  demand: {
    ...demand,
    query_page_dataset: traffic.DATASET_GSC_QUERY_PAGE_DAILY,
  },
  visibility: { ...visibility, ...promptLibrary.cohorts },
  projects: {
    ...projectReads,
    prompt_set_name: promptLibrary.prompt_set_name,
    min_repetitions: audits.min_repetitions,
    max_repetitions: audits.max_repetitions,
  },
  errors,
  agent: { ...agentRuntime },
  abuse,
  storage,
  audit_schedules: {
    ...auditSchedules,
    selectable_engines: selectableEngines,
    min_interval_minutes: auditSchedules.settings.min_interval_minutes,
  },
  crawl_schedules: crawlSchedules,
  discovery: { ...discovery, industry_library: industryLibrary },
  source_pages: sourcePages,
  audits: { ...audits, url_identity: urlIdentity, commerce_shelf: commerceShelf },
  commerce: {
    ...commerce,
  },
  opportunity: {
    ...opportunityDefaults,
    opportunities: { ...opportunities },
    actions: { ...actions },
    earned_actions: earnedActions,
    source_patterns: { ...sourcePatterns },
    source_pages: { ...sourcePageVocabulary },
    tracking_query_params: siteHealth.tracking_params,
    refresh: {
      ...opportunityDefaults.refresh,
      finding_class_defect: 'defect',
      change_analyzer_version: siteHealth.change_intel.analyzer_version,
      change_class_regression: siteHealth.change_intel.class_regression,
      change_class_critical: siteHealth.change_intel.class_critical,
      change_max_observations: siteHealth.change_intel.max_observations,
      change_state_available: siteHealth.change_intel.state_available,
      content_change_field: siteHealth.change_intel.change_field,
      source_page_outcome_inspected: sourcePageVocabulary.INSPECTION_INSPECTED,
    },
  },
  models: { ...modelGateway, jev, quality },
  workspaces: workspaceRuntime,
  public_api: publicApi,
  providers,
  content_differentiation: {
    ...contentDifferentiation,
    stop_words: demand.stop_words,
  },
  content_optimization: contentOptimization,
  content_rules: contentRules,
  site_health: siteHealth,
  site_health_runtime: siteHealthRuntime,
  web_fetch: siteHealth.web_fetch,
  traffic: {
    ...traffic,
    url_schemes: siteHealth.web_fetch.schemes,
    url_ports: siteHealth.web_fetch.ports,
    ignored_query_keys: [...siteHealth.tracking_params, ...siteHealth.ignored_query_keys].sort(
      compareText,
    ),
  },
  agent_context: agentContext,
  agent_skills: agentSkills,
  mcp: {
    ...mcp,
    constants: {
      ...mcp.constants,
      api_request_body_max_bytes: api.request_body_max_bytes,
    },
  },
  prompts: {
    ...promptLibrary.prompts,
    generation: promptGeneration,
    brand: brandPrompts,
    candidate: {
      ...promptLibrary.prompts.candidate,
      quality_gates_reported: qualityGatesReported,
    },
  },
  brand_identity: {
    ...brandIdentity,
    suggestion_pending: audits.observed_competitors.status_pending,
    suggestion_accepted: audits.observed_competitors.status_accepted,
  },
  brand_evidence: brandEvidence,
  brand_logos: brandLogos,
  internal_links: internalLinks,
  perception,
  alerts,
  rank_tracking: rankTracking,
  meta_suggestions: metaSuggestions,
};

/** The host and port the service listens on. */
const listenSpecs = {
  host: { env: ['HOST'], type: 'str', default: '' },
  port: { env: ['PORT'], type: 'str', default: '' },
} satisfies Record<string, SettingSpec>;

const isSettingSpec = (value: unknown): value is SettingSpec =>
  settingSpecSchema.safeParse(value).success;

function settingCatalog(): [string, SettingSpec][] {
  const catalog: [string, SettingSpec][] = [];
  const seen = new Set<object>();
  const visit = (name: string, value: unknown) => {
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (isSettingSpec(value)) catalog.push([name, value]);
    else if (!Array.isArray(value) && !(value instanceof Set) && !(value instanceof Map))
      for (const [key, child] of Object.entries(value)) visit(key, child);
  };
  visit('policy', { policy, executionSpecs, listenSpecs });
  return catalog;
}
const catalog = settingCatalog();

function resolveSettings(env: Env): Settings {
  return new Settings(catalog, env);
}

export function databaseSettings(source: SettingSource) {
  const setting = <K extends keyof typeof policy.settings>(name: K) => resolveSetting(name, source);
  return {
    poolSize: setting('db_pool_size'),
    maxOverflow: setting('db_max_overflow'),
    poolRecycleSeconds: setting('db_pool_recycle_seconds'),
    poolTimeoutSeconds: setting('db_pool_timeout_seconds'),
    connectTimeoutSeconds: setting('db_connect_timeout_seconds'),
    statementTimeoutMs: setting('db_statement_timeout_ms'),
    lockTimeoutMs: setting('db_lock_timeout_ms'),
    idleTransactionTimeoutMs: setting('db_idle_transaction_timeout_ms'),
    sslMode: choiceSetting(policy.settings.db_ssl_mode, source, ['disable', 'require']),
  };
}

export function migrationTimeouts(source: SettingSource) {
  return {
    lockTimeoutMs: resolveSetting('migration_lock_timeout_ms', source),
    statementTimeoutMs: resolveSetting('migration_statement_timeout_ms', source),
  };
}

function resolveSetting<K extends keyof typeof policy.settings>(
  name: K,
  source: SettingSource,
): SettingValue<(typeof policy.settings)[K]> {
  return resolveSpec(name, policy.settings[name], source);
}

type AppEnv = 'development' | 'test' | 'production';

export type ServiceConfig = {
  /** Every catalogued setting, resolved and validated once at startup. */
  settings: Settings;
  execution: ReturnType<typeof executionSettings>;
  appName: string;
  appEnv: AppEnv;
  host: string;
  port: number;
  databaseUrl: string;
  database: {
    poolSize: number;
    maxOverflow: number;
    poolRecycleSeconds: number;
    poolTimeoutSeconds: number;
    connectTimeoutSeconds: number;
    statementTimeoutMs: number;
    lockTimeoutMs: number;
    idleTransactionTimeoutMs: number;
    sslMode: 'disable' | 'require';
  };
  requestIdHeader: string;
  auth: {
    frontendUrl: string;
    /** Where the API is reached when it differs from `frontendUrl`. */
    publicApiUrl: string;
    /**
     * Host names the API answers to (DNS-rebinding guard): loopback, the hosts
     * of `frontendUrl` and `publicApiUrl`, and `ALLOWED_HOSTS`. `*` allows any.
     */
    allowedHosts: ReadonlySet<string>;
    /** HMAC key for public API key secrets; only the digest is stored. */
    apiKeyPepper: string;
    limits: Record<keyof typeof policy.abuse, number>;
    /** Injected provider transport for recorded-fixture tests. */
    fetch?: typeof fetch;
    /**
     * Injected for tests that act as several users: the request's user id, or
     * null for the local user. Production always acts as the local user.
     */
    actingUser?: (request: Request) => Promise<string | null>;
  };
  readinessTimeoutMs: number;
};

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/** Host names from URLs or bare names (`example.com`, `*`), lower-cased. */
function allowedHosts(entries: readonly string[]): ReadonlySet<string> {
  const hosts = new Set(LOOPBACK_HOSTS);
  for (const raw of entries) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    try {
      hosts.add(
        entry.includes('://') ? new URL(entry).hostname : new URL(`http://${entry}`).hostname,
      );
    } catch {
      if (entry === '*') hosts.add(entry);
      else throw new ConfigError(`Invalid host in ALLOWED_HOSTS: ${raw.trim()}`);
    }
  }
  return hosts;
}

// The TCP port range is a protocol fact, not policy; the default is exported.
const MAX_TCP_PORT = 65_535;

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return policy.api.service_port;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > MAX_TCP_PORT) {
    throw new ConfigError('PORT must be a TCP port number');
  }
  return port;
}

function isDevelopmentEnv(appEnv: AppEnv): boolean {
  return policy.development_env_names.includes(appEnv);
}

function appEnvironment(settings: Settings): AppEnv {
  const appEnv = resolveSetting('app_env', settings);
  if (appEnv === 'development' || appEnv === 'test' || appEnv === 'production') return appEnv;
  throw new ConfigError(
    `APP_ENV must be set to one of ${policy.settings.app_env.values.join(', ')}`,
  );
}

const placeholderPatterns = policy.secret_policy.placeholder_patterns.map(
  (pattern) => new RegExp(pattern, 'iu'),
);

function secretIsPlaceholder(value: string): boolean {
  return placeholderPatterns.some((pattern) => pattern.test(value.trim()));
}

export function secretIsWeak(value: string): boolean {
  const rules = policy.secret_policy;
  return (
    new TextEncoder().encode(value).length < rules.min_bytes ||
    new Set(value).size < rules.min_unique_chars ||
    secretIsPlaceholder(value) ||
    rules.weak_words.includes(value.trim().toLowerCase())
  );
}

/**
 * Outside development the application secrets must be strong and independent.
 * A self-hosted install has no sign-in, so these are its only secrets.
 */
function productionSecretProblems(source: SettingSource): string[] {
  const secrets = {
    ENCRYPTION_KEY: String(resolveSetting('encryption_key', source)),
    REFERRAL_HASH_SALT: String(resolveSetting('referral_hash_salt', source)),
    API_KEY_PEPPER: String(resolveSetting('api_key_pepper', source)),
  };
  const values = Object.values(secrets);
  const issues = Object.entries(secrets)
    .filter(([, value]) => secretIsWeak(value))
    .map(([name]) => `${name} does not meet the production strength policy`);
  if (new Set(values).size !== values.length)
    issues.push('application secrets must be independent');
  // MCP is optional, but once enabled its token grants read and write access.
  const mcpToken = String(resolveSettingSpec(mcp.settings.token, source));
  if (mcpToken && secretIsWeak(mcpToken))
    issues.push(
      `MCP_TOKEN does not meet the production strength policy (at least ${policy.secret_policy.min_bytes} bytes of random characters, e.g. \`openssl rand -hex 32\`)`,
    );
  return issues;
}

export function assertDeployable(config: ServiceConfig, force = false): void {
  if (isDevelopmentEnv(config.appEnv) && !force) return;
  const issues = productionSecretProblems(config.settings);
  issues.push(...poolProblems(config.database));
  if (issues.length) throw new ConfigError(issues.join('; '));
}

function poolProblems(database: ServiceConfig['database']) {
  return database.poolSize + database.maxOverflow > interactiveCapacity.slots
    ? []
    : ['The API database pool must exceed the interactive work slots'];
}

// Auxiliary owners resolve the same startup input. Keep it out of loggable
// configuration objects because an environment can contain unrelated secrets.
/**
 * Resolve the service configuration from `env` (defaults to `process.env`):
 * every catalogued setting is resolved and validated here, once, and owners
 * read `config.settings` instead of the environment.
 */
export function loadConfig(env: Env = process.env): ServiceConfig {
  const settings = resolveSettings(env);
  const appEnv = appEnvironment(settings);
  validateSiteHealthSettings(settingValues(siteHealth.settings, settings));
  validateJevSettings(settingValues(jev, settings));
  loadWorkerSettings(settings);
  const setting = <K extends keyof typeof policy.settings>(name: K) =>
    resolveSetting(name, settings);
  const config: ServiceConfig = {
    settings,
    execution: executionSettings(settings),
    appName: setting('app_name'),
    appEnv,
    // Loopback by default: there is no login, so binding every interface is an
    // explicit choice (the Docker image sets HOST=0.0.0.0 behind a loopback port).
    host: String(settings.of(listenSpecs.host)).trim() || '127.0.0.1',
    port: parsePort(String(settings.of(listenSpecs.port))),
    databaseUrl: setting('database_url'),
    database: databaseSettings(settings),
    requestIdHeader: setting('request_id_header'),
    auth: {
      frontendUrl: setting('frontend_url'),
      publicApiUrl: setting('public_api_url'),
      allowedHosts: allowedHosts([
        setting('frontend_url'),
        setting('public_api_url'),
        ...String(setting('allowed_hosts')).split(','),
      ]),
      apiKeyPepper: setting('api_key_pepper'),
      limits: settingValues(policy.abuse, settings),
    },
    readinessTimeoutMs: policy.api.readiness_timeout_seconds * 1000,
  };
  assertDeployable(config);
  return config;
}
