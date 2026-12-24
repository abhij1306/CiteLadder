import { defineConfig } from 'vitest/config';

import { workerDatabaseCount } from './test/worker-databases.ts';

const workerDatabases = workerDatabaseCount();

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/environment.ts', 'test/queue-isolation.ts', 'test/record-answers.ts'],
    fileParallelism: workerDatabases > 0,
    ...(workerDatabases > 0 && { maxWorkers: workerDatabases }),
    coverage: {
      provider: 'istanbul',
      include: ['src/**/*.ts'],
      exclude: ['src/generated/**'],
      reporter: ['text-summary', 'json-summary', 'lcov'],
    },
  },
});
