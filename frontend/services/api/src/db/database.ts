/**
 * PostgreSQL pool and Kysely instance.
 *
 * Pool size, recycle age, acquisition and command timeouts, and the
 * server-side statement, lock and idle-in-transaction timeouts. The SQL
 * migrations (`migrations/`) are the only schema author; this module holds
 * generated types, never DDL.
 */
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';

import type { ServiceConfig } from '../config.ts';
import { runnerStop } from '../config/execution.ts';
import type { DB } from '../generated/db-schema.ts';
import { getLogger } from '../logging.ts';
import { rethrowDatabaseFailure } from './errors.ts';
import { noOutage, retryInterruptedReads, throughInterruption } from './interruptions.ts';

function keepCalendarDaysInUtc() {
  pg.defaults.parseInputDatesAsUTC = true;
  pg.types.setTypeParser(pg.types.builtins.DATE, (day) => new Date(`${day}T00:00:00Z`));
}
keepCalendarDaysInUtc();

export type Database = Kysely<DB>;

export const APP_DATABASE_ROLE = 'citeladder_app';
const SERVER_CANCEL_GRACE_MS = 5000;

/** Run `work` in the caller's transaction when `db` is one, else in a new transaction. */
export function inTransaction<T>(db: Database, work: (trx: Database) => Promise<T>): Promise<T> {
  return db.isTransaction ? work(db) : db.transaction().execute(work);
}

export const matchesAsFilter = (column: string, value: string) =>
  sql<boolean>`(${sql.ref(column)} = ${value}::uuid) is true`;

export const matchesUnseen = (column: string, value: string) =>
  sql<boolean>`${sql.ref(column)} = (select ${value}::uuid)`;

export function readWithoutRowLoops<T>(db: Database, read: (trx: Database) => Promise<T>) {
  return inTransaction(db, async (trx) => {
    await sql`set local enable_nestloop = off`.execute(trx);
    const result = await read(trx);
    await sql`set local enable_nestloop to default`.execute(trx);
    return result;
  });
}

/**
 * Logs the current database's on-disk size, so a log-based alert can watch
 * disk usage. Returns the size in bytes.
 */
export async function observeDatabaseSize(db: Database): Promise<number> {
  const { rows } = await sql<{
    size_bytes: string;
  }>`select pg_database_size(current_database())::text as size_bytes`.execute(db);
  const sizeBytes = Number(rows[0]?.size_bytes);
  getLogger('db').info('database_size_observed', { size_bytes: sizeBytes });
  return sizeBytes;
}

export type DatabaseConfig = Pick<ServiceConfig, 'database' | 'databaseUrl' | 'appName'> & {
  execution?: Pick<ServiceConfig['execution'], 'poolSize'>;
};

const SESSION_SETTINGS = '-c effective_io_concurrency=0 -c jit=off';

type PoolUse = { execution?: boolean; leases?: boolean };

function poolMax(config: DatabaseConfig, use: PoolUse) {
  if (use.leases) return runnerStop.leasePoolSize;
  if (use.execution && config.execution) return config.execution.poolSize;
  return config.database.poolSize + config.database.maxOverflow;
}

export function poolOptions(config: DatabaseConfig, use: PoolUse = {}): pg.PoolConfig {
  const db = config.database;
  return {
    connectionString: config.databaseUrl,
    max: poolMax(config, use),
    maxLifetimeSeconds: db.poolRecycleSeconds,
    connectionTimeoutMillis: Math.max(db.poolTimeoutSeconds, db.connectTimeoutSeconds) * 1000,
    query_timeout: db.statementTimeoutMs + SERVER_CANCEL_GRACE_MS,
    statement_timeout: db.statementTimeoutMs,
    lock_timeout: db.lockTimeoutMs,
    keepAlive: true,
    idle_in_transaction_session_timeout: db.idleTransactionTimeoutMs,
    application_name: config.appName,
    options: SESSION_SETTINGS,
    ssl: db.sslMode === 'require' ? { rejectUnauthorized: false } : false,
  };
}

export function createDatabase(config: DatabaseConfig, use: PoolUse = {}): Database {
  const pool = new pg.Pool(poolOptions(config, use));
  pool.on('error', (error) => getLogger('db').exception('database_idle_client_lost', error));
  pool.on('connect', (client) =>
    client.on('error', (error) => {
      getLogger('db').warning('database_connection_lost', { error: error.message });
      void client.end();
    }),
  );
  const outage = noOutage();
  const db = new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: {
        Client: pg.Client,
        options: pool.options,
        connect: () =>
          throughInterruption(() => pool.connect(), { outage }).catch(rethrowDatabaseFailure),
        end: () => pool.end(),
      },
      onCreateConnection: (connection) => {
        const execute = connection.executeQuery.bind(connection);
        connection.executeQuery = <R>(...query: Parameters<typeof execute>) =>
          execute<R>(...query).catch(rethrowDatabaseFailure);
        return Promise.resolve();
      },
    }),
  });
  retryInterruptedReads(db.getExecutor(), outage);
  return db;
}
