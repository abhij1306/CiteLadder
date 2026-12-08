import { isInheritedCredential } from './inherited-credentials.ts';
import { workerDatabaseCount, workerDatabaseUrl } from './worker-databases.ts';

const inheritedCredentials = Object.entries(process.env)
  .filter(([name, value]) => value && isInheritedCredential(name))
  .map(([name]) => name);
if (inheritedCredentials.length)
  throw new Error(
    `Clear provider configuration before API tests: ${inheritedCredentials.join(', ')}`,
  );
if (workerDatabaseCount() > 0) {
  const poolId = process.env.VITEST_POOL_ID ?? '1';
  for (const name of ['API_TEST_DATABASE_URL', 'API_TEST_OWNER_DATABASE_URL']) {
    const url = process.env[name];
    if (url) process.env[name] = workerDatabaseUrl(url, poolId);
  }
}
process.env.CITELADDER_DISABLE_DOTENV = '1';
process.env.APP_ENV = 'test';
