import { resolveSpec, type SettingSource, type SettingSpec } from './settings.ts';

export const heartbeatFailureLimit = 2;
export const interactiveExecution = {
  admissionSeconds: 30,
  timeoutSeconds: 240,
  concurrency: 2,
  crawlSetupSeconds: 2.5,
  propertyListSeconds: 30,
  crawlSetupLimits: {
    concurrency: 1,
    maxDocuments: 100,
    maxSiteUrls: 10_000,
    maxDecodedBytes: 4 * 1024 * 1024,
  },
};

export const interactiveCapacity = {
  slots: 5,
  slotsPerHolder: 3,
  retryAfterSeconds: 15,
  queuedTurnMaxSeconds: 3600,
  shutdownGraceMs: 8000,
};

export const databaseInterruption = {
  budgetMs: 5000,
  baseDelayMs: 200,
  maxDelayMs: 1500,
  quietMs: 30_000,
  retryAfterSeconds: 5,
  taskParkSeconds: 30,
  taskParkMaxSeconds: 300,
  taskProbeSeconds: 90,
  scheduleRetryMaxSeconds: 900,
  outageQuietSeconds: 1800,
  uncountedTaskSeconds: 21_600,
  uncountedRetryMaxSeconds: 900,
};

export const failedCallRelease = {
  capacity: 1000,
  baseDelayMs: 250,
  maxDelayMs: 10_000,
  budgetMs: 3_600_000,
  maxRefusals: 6,
  stopMs: 1500,
};

export const interactiveSyncCapacity = { ...interactiveCapacity, slots: 3 };
export const interactiveDiscoveryCapacity = { ...interactiveCapacity, slots: 6 };

export const eventStreamCapacity = { streams: 16, reservedForNewUsers: 6 };

export const workTurnCapacity = {
  answerReads: { slots: 2, perHolder: 1, waiting: 12, waitSeconds: 20, retryAfterSeconds: 10 },
  heavyWork: { slots: 1, perHolder: 1, waiting: 4, waitSeconds: 20, retryAfterSeconds: 30 },
  crawlLogBatches: {
    slots: 2,
    perHolder: 1,
    waiting: 40,
    waitSeconds: 20,
    retryAfterSeconds: 5,
    bytes: { total: 12 * 1024 * 1024, perHolder: 8 * 1024 * 1024 },
  },
};
export const largeLogBatch = { bytes: 1024 * 1024, gzipRatio: 10 };
export const catalogImportWaitSeconds = 120;
export const storeReadCapacity = { ...interactiveCapacity, slots: 3, slotsPerHolder: 1 };

export const launchWrites = { lockWaitMs: 20_000 };

export const runnerLanes = {
  idlePollMs: 5000,
  transientFailureLimit: 3,
  transientRetryMs: 5000,
  transientRetryMaxMs: 60_000,
  admissionRssBytes: 768 * 1024 * 1024,
};

export const runnerDatabaseWait = { budgetMs: 480_000, maxDelayMs: 15_000 };

export const periodicPhases = {
  retryDelayMs: 1000,
  overrunLimit: 2,
  stuckTicks: 6,
  outageShare: 0.5,
};

export const cleanupPhaseMs = 2000;

export const runnerStart = { claimSeconds: 120 };

export const handoverLeadMs = 180_000;

const runnerTailMs = 600_000;

export const runnerStop = {
  laneGraceMs: 120_000,
  hardStopMs: runnerTailMs - 60_000,
  shutdownGraceMs: 5000,
  releaseCapMs: 3000,
  leasePoolSize: 2,
};

const defaults = {
  drainLockWaitMs: 15_000,
  drainLockPollMs: 250,
};

const integer = (
  name: string,
  value: number,
  maximum: number,
): SettingSpec & { default: number } => ({
  env: [name],
  type: 'int',
  default: value,
  minimum: 1,
  maximum,
});

/** The runner's execution settings, resolved like every other setting. */
export const executionSpecs = {
  budget_seconds: integer('RUNNER_BUDGET_SECONDS', 300, 3600),
  pool_size: integer('RUNNER_DB_POOL_SIZE', 4, 4),
};

export function executionSettings(source: SettingSource) {
  const setting = <K extends keyof typeof executionSpecs>(name: K) =>
    resolveSpec(name, executionSpecs[name], source);
  return {
    // How long a later execution waits for an active drain before leaving it the work.
    drainLockWaitMs: defaults.drainLockWaitMs,
    drainLockPollMs: defaults.drainLockPollMs,
    budgetSeconds: setting('budget_seconds'),
    poolSize: setting('pool_size'),
  };
}

export const DRAIN_LOCK = 'citeladder-runner-drain';
