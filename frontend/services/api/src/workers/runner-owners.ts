import { randomUUID } from 'node:crypto';
import { crawlLogTick } from '../crawl-logs/maintenance.ts';
import { policy, type ServiceConfig } from '../config.ts';
import { resolveSettingSpec } from '../config/settings.ts';
import { loadWorkerSettings } from '../config/analytics.ts';
import { observeDatabaseSize, type Database } from '../db/database.ts';
import { createAgentBindings } from '../agent/bindings.ts';
import { auditRuntime } from '../audits/config.ts';
import { auditProjections } from '../audits/projections.ts';
import { AuditMaintenance } from '../audits/maintenance.ts';
import { reconcileResearch } from '../search-intelligence/maintenance.ts';
import { recoverAnalyticsLeases } from '../queue/analytics-recovery.ts';
import {
  recoverDiscoveryLeases,
  recoverIntegrationLeases,
  releaseOwnedLeases,
} from '../queue/recovery.ts';
import {
  ANALYTICS_LANE,
  DISCOVERY_LANE,
  INTEGRATION_LANE,
  SITE_HEALTH_LANE,
  type Suspects,
} from '../queue/task-queue.ts';
import { AnalyticsWorker } from './analytics-worker.ts';
import {
  ANALYTICS_COMPUTE_KINDS,
  ANALYTICS_KIND_NAMES,
  ANALYTICS_ONE_PER_RUNNER_KINDS,
  ANALYTICS_WEB_FETCH_KINDS,
} from './analytics-kinds.ts';
import { DiscoveryWorker } from './discovery-worker.ts';
import { IntegrationWorker } from './integration-worker.ts';
import { IntegrationDispatcher } from './integration-dispatcher.ts';
import { AgentWorker } from './agent-worker.ts';
import { AuditWorker } from '../audits/worker.ts';
import { AuditScheduler, schedulerSettings } from './audit-scheduler.ts';
import { CrawlScheduler, crawlSchedulerSettings } from './crawl-scheduler.ts';
import { SiteHealthWorker } from './site-health-worker.ts';
import { integrationSettings } from '../integrations/config.ts';
import { siteWorkerSettings } from '../site-health/runtime.ts';
import { cleanupMcpProtocol } from '../mcp/maintenance.ts';
import { pruneSecurityEvents, pruneUsageWindows } from '../abuse/usage.ts';
import { purgeApiIdempotency } from '../public-api/idempotency.ts';
import { purgeDeletedProjects } from '../projects/deletion.ts';
import { maintainLease } from '../queue/heartbeat.ts';
import type { RunnerLane } from './runner.ts';

async function untilAdmissionEnds<T>(
  canAdmit: () => boolean,
  work: (signal: AbortSignal) => Promise<T>,
  pollMs = 1_000,
): Promise<T> {
  const admission = maintainLease(() => Promise.resolve(canAdmit()), pollMs);
  try {
    return await work(admission.signal);
  } finally {
    await admission.stop();
  }
}

export type RunnerOwnerOptions = { signal?: AbortSignal; leaseDb?: Database };

export function runnerOwners(
  db: Database,
  config: ServiceConfig,
  options: RunnerOwnerOptions = {},
) {
  const { signal, leaseDb } = options;
  const env = config.settings;
  const runtime = auditRuntime(env);
  const slots = Math.max(1, config.execution.poolSize - 1);
  runtime.audits.worker_concurrency = Math.min(
    runtime.audits.worker_concurrency,
    runtime.audits.runner_in_flight,
  );
  const projections = auditProjections(db);
  const analyticsSettings = loadWorkerSettings(env);
  const analyticsOwner = `runner-analytics:${randomUUID()}`;
  const analytics = (kinds: readonly string[], suspects: Suspects, concurrency = 1) =>
    new AnalyticsWorker(db, analyticsSettings, {
      owner: analyticsOwner,
      kinds,
      suspects,
      signal,
      leaseDb,
      concurrency,
    });
  const compute = analytics(
    ANALYTICS_COMPUTE_KINDS,
    'exclude',
    Math.min(analyticsSettings.concurrency, Math.max(1, slots - 1)),
  );
  const projecting = analytics(ANALYTICS_ONE_PER_RUNNER_KINDS, 'exclude');
  const fetching = analytics(ANALYTICS_WEB_FETCH_KINDS, 'exclude');
  const analyticsSuspects = analytics(ANALYTICS_KIND_NAMES, 'only');
  const discovery = new DiscoveryWorker(db, { env });
  const integration = new IntegrationWorker(db, undefined, integrationSettings(env));
  const agent = new AgentWorker(db, () => createAgentBindings(db, env, config));
  const audit = new AuditWorker(
    db,
    runtime,
    String(resolveSettingSpec(policy.settings.encryption_key, env)),
    projections,
  );
  const siteOwner = `runner-site:${randomUUID()}`;
  const siteWorker = (suspects: Suspects) =>
    new SiteHealthWorker(db, {
      settings: siteWorkerSettings(env),
      owner: siteOwner,
      signal,
      leaseDb,
      suspects,
      upkeep: suspects === 'exclude',
    });
  const site = siteWorker('exclude');
  const siteSuspects = siteWorker('only');
  const owner = `runner-discovery:${randomUUID()}`;
  const maintenance = new AuditMaintenance(db, projections.finalize);
  const scheduler = new AuditScheduler(db, runtime, schedulerSettings(env));
  const crawlScheduler = new CrawlScheduler(db, crawlSchedulerSettings(env));
  const dispatcher = new IntegrationDispatcher(db);
  const crawler = 'web-fetch';
  return {
    lanes: [
      {
        name: 'analytics-suspects',
        solo: true,
        run: () => analyticsSuspects.runOnce(),
        nextDue: () => analyticsSuspects.nextDue(),
      },
      {
        name: 'site-health-suspects',
        solo: true,
        run: (canAdmit) => siteSuspects.runOnce(1, canAdmit),
        nextDue: () => siteSuspects.nextDue(),
      },
      {
        name: 'analytics',
        refills: true,
        run: (canClaim) => compute.drain(canClaim),
        nextDue: () => compute.nextDue(),
      },
      {
        name: 'analytics-projections',
        run: () => projecting.runOnce(),
        nextDue: () => projecting.nextDue(),
      },
      {
        name: 'analytics-fetch',
        group: crawler,
        run: () => fetching.runOnce(),
        nextDue: () => fetching.nextDue(),
      },
      {
        name: 'discovery',
        group: crawler,
        run: () => discovery.runOnce(owner, undefined, signal),
        nextDue: () => discovery.nextDue(),
      },
      {
        name: 'integrations',
        run: (canAdmit) => untilAdmissionEnds(canAdmit, (signal) => integration.runOnce(signal)),
        nextDue: () => integration.nextDue(),
      },
      { name: 'agent', run: () => agent.runOnce(), nextDue: () => agent.nextDue() },
      {
        name: 'audits',
        run: async (canAdmit) => {
          const reclaimed = await maintenance.recoverLeases(new Date(), canAdmit);
          return reclaimed + (canAdmit() ? await audit.drain(canAdmit) : 0);
        },
        nextDue: () => audit.nextDue(),
      },
      {
        name: 'site-health',
        group: crawler,
        lead: true,
        upkeepMs: site.settings.backstopInterval * 1000,
        run: (canAdmit, peersDue) =>
          site.drain(Math.min(site.settings.concurrency, slots), canAdmit, peersDue),
        nextDue: () => site.nextDue(),
      },
    ] satisfies RunnerLane[],
    periodic: [
      {
        name: 'lease-recovery',
        run: async (canAdmit) => {
          const steps = [
            () => recoverAnalyticsLeases(db, analyticsSettings.leaseReclaimBatchSize),
            () => site.recoverLeases(),
            () => recoverDiscoveryLeases(db),
            () => recoverIntegrationLeases(db),
            () => maintenance.recoverLeases(new Date(), canAdmit),
          ];
          let reclaimed = 0;
          for (const step of steps) if (canAdmit()) reclaimed += await step(); // NOSONAR
          return reclaimed;
        },
      },
      { name: 'database-size', run: () => observeDatabaseSize(db) },
      {
        name: 'mcp-protocol-cleanup',
        run: (canAdmit) => cleanupMcpProtocol(db, new Date(), canAdmit),
      },
      {
        name: 'api-idempotency-cleanup',
        run: (canAdmit) => purgeApiIdempotency(db, new Date(), canAdmit),
      },
      {
        name: 'usage-window-cleanup',
        run: (canAdmit) =>
          pruneUsageWindows(
            db,
            new Date(),
            Number(resolveSettingSpec(policy.abuse.usage_window_cleanup_batch, config.settings)),
            canAdmit,
          ),
      },
      {
        name: 'security-event-retention',
        run: (canAdmit) =>
          pruneSecurityEvents(
            db,
            new Date(),
            {
              retentionDays: Number(
                resolveSettingSpec(policy.abuse.security_event_retention_days, config.settings),
              ),
              batch: Number(
                resolveSettingSpec(policy.abuse.security_event_prune_batch, config.settings),
              ),
            },
            canAdmit,
          ),
      },
      { name: 'project-deletion', run: (canAdmit) => purgeDeletedProjects(db, canAdmit) },
      { name: 'audit-maintenance', run: (canAdmit) => maintenance.runOnce(new Date(), canAdmit) },
      {
        name: 'research-recovery',
        run: (canAdmit) => reconcileResearch(db, new Date(), canAdmit),
      },
      { name: 'audit-scheduler', run: (canAdmit) => scheduler.runOnce(scheduler.now(), canAdmit) },
      {
        name: 'crawl-scheduler',
        run: (canAdmit) => crawlScheduler.runOnce(crawlScheduler.now(), canAdmit),
      },
      { name: 'integration-dispatcher', run: (canAdmit) => dispatcher.runOnce(canAdmit) },
      { name: 'crawl-log-maintenance', run: (canAdmit) => crawlLogTick(db, new Date(), canAdmit) },
    ] satisfies RunnerLane[],
    release: async () => {
      const held = [
        () => releaseOwnedLeases(leaseDb ?? db, ANALYTICS_LANE, { owner: analyticsOwner }),
        () => releaseOwnedLeases(leaseDb ?? db, SITE_HEALTH_LANE, { owner: siteOwner }),
        () => releaseOwnedLeases(leaseDb ?? db, DISCOVERY_LANE, { owner }),
        () => releaseOwnedLeases(leaseDb ?? db, INTEGRATION_LANE, { owner: integration.owner }),
      ];
      const outcomes = await Promise.allSettled(held.map((release) => release()));
      return outcomes.reduce(
        (sum, outcome) => sum + (outcome.status === 'fulfilled' ? outcome.value : 0),
        0,
      );
    },
  };
}

export type RunnerOwners = ReturnType<typeof runnerOwners>;
