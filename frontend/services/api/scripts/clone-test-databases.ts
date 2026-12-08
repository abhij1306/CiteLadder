import pg from 'pg';

import {
  WORKER_DATABASES_ENV,
  workerDatabaseCount,
  workerDatabaseUrl,
} from '../test/worker-databases.ts';

const ownerUrl = process.env.API_TEST_OWNER_DATABASE_URL;
const count = workerDatabaseCount();
if (!ownerUrl || count === 0)
  throw new Error(`Set API_TEST_OWNER_DATABASE_URL and ${WORKER_DATABASES_ENV} (a worker count).`);

const template = new URL(ownerUrl).pathname.slice(1);
const admin = new pg.Client({
  connectionString: Object.assign(new URL(ownerUrl), { pathname: '/postgres' }).href,
});
await admin.connect();
try {
  for (let poolId = 1; poolId <= count; poolId += 1) {
    const name = new URL(workerDatabaseUrl(ownerUrl, String(poolId))).pathname.slice(1);
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${template}"`);
  }
} finally {
  await admin.end();
}
