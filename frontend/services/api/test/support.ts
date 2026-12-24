import { randomUUID } from 'node:crypto';

import { SignJWT, jwtVerify } from 'jose';
import { onTestFinished, vi } from 'vitest';

import { authorize, type Authorized, type Permission } from '../src/commands/permission.ts';
import { loadConfig, type ServiceConfig } from '../src/config.ts';
import { ApiError } from '../src/errors.ts';
import { createDatabase, type Database } from '../src/db/database.ts';
import { fixtureWorkspaceName } from './fixture-workspace.ts';

const TEST_SESSION_KEY = 'api-service-test-session-key-0123456789abcdef';
/** The cookie a test sends to act as a fixture user; the app acts as the local user without it. */
export const TEST_SESSION_COOKIE = 'citeladder_session';

/** Tests act as fixture users through a signed test cookie (`ServiceConfig.auth.actingUser`). */
async function actingUser(request: Request): Promise<string | null> {
  const prefix = `${TEST_SESSION_COOKIE}=`;
  const token = (request.headers.get('cookie') ?? '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length);
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(TEST_SESSION_KEY));
    if (typeof payload.sub === 'string') return payload.sub;
  } catch {
    /* Refused below. */
  }
  throw new ApiError(401, 'Invalid token');
}

export function testConfig(overrides: Record<string, string> = {}): ServiceConfig {
  const databaseUrl = process.env.API_TEST_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      'API_TEST_DATABASE_URL must name the migrated local database (`pnpm test:api` sets it); the suite writes and deletes fixture rows there.',
    );
  }
  const config = loadConfig({ APP_ENV: 'test', DATABASE_URL: databaseUrl, ...overrides });
  // Set in place: a copy would lose the environment `configEnvironment` keys on this object.
  config.auth.actingUser = actingUser;
  return config;
}

export function testDatabase(config: ServiceConfig = testConfig()): Database {
  return createDatabase(config);
}

export function failingInserts(db: Database, table: string, error: Error): Database {
  return db.withPlugin({
    transformQuery: ({ node }) => {
      if (node.kind === 'InsertQueryNode' && JSON.stringify(node.into).includes(`"${table}"`))
        throw error;
      return node;
    },
    transformResult: ({ result }) => Promise.resolve(result),
  });
}

export const requestOutside = () =>
  fetch('http://127.0.0.1:65500/').then(
    () => {},
    () => {},
  );

export const timingOutInserts = (db: Database, table: string) =>
  failingInserts(db, table, databaseFault('57014'));

export const databaseFault = (code: string) =>
  Object.assign(new Error('database unavailable'), { code });

/** The test database URL, for fixtures and schema tests that open their own connection. */
export function ownerDatabaseUrl(): string {
  return testConfig().databaseUrl;
}

/**
 * Run fixture work on its own connection, as the schema owner the app also
 * connects as: tests that arrange or remove append-only evidence and attempt
 * rows do it here, apart from the code under test.
 */
export async function asOwner<T>(work: (owner: Database) => Promise<T>): Promise<T> {
  const owner = createDatabase(testConfig({ DATABASE_URL: ownerDatabaseUrl() }));
  try {
    return await work(owner);
  } finally {
    await owner.destroy();
  }
}

export function ownerActor<P extends Permission>(
  workspaceId: string,
  userId: string,
  required: P,
): Authorized<P> {
  return authorize({ kind: 'member', workspaceId, userId, role: 'owner', scopes: 'all' }, required);
}

export function sessionToken(claims: Record<string, unknown>, key = TEST_SESSION_KEY) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(key));
}

export function holdClock(at: Date = new Date()): void {
  vi.useFakeTimers({ toFake: ['Date'], now: at });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

export class Fixtures {
  private readonly users: string[] = [];
  private readonly workspaces: string[] = [];
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async user(options: { active?: boolean; sessionVersion?: number } = {}): Promise<string> {
    const id = randomUUID();
    await this.db
      .insertInto('users')
      .values({
        id,
        email: `${id}@example.test`,
        role: 'user',
        registration_origin: 'operator',
        is_active: options.active ?? true,
        session_version: options.sessionVersion ?? 0,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute();
    this.users.push(id);
    return id;
  }

  /** A tenant workspace created with its Owner, as workspace creation does. */
  async ownedWorkspace(ownerId: string): Promise<string> {
    const insert = async (trx: Database) => {
      const workspaceId = await this.insertWorkspace(trx);
      await this.insertMember(trx, workspaceId, ownerId, 'owner');
      return workspaceId;
    };
    const id = this.db.isTransaction
      ? await insert(this.db)
      : await this.db.transaction().execute(insert);
    this.workspaces.push(id);
    return id;
  }

  async joinedWorkspace(
    userId: string,
    options: { role?: 'admin' | 'member' | 'viewer' } = {},
  ): Promise<string> {
    const id = await this.ownedWorkspace(await this.user());
    await this.member(id, userId, options.role ?? 'admin');
    return id;
  }

  /** Add a member, as an accepted invitation does. */
  async member(workspaceId: string, userId: string, role: string): Promise<void> {
    await this.insertMember(this.db, workspaceId, userId, role);
  }

  private async insertWorkspace(db: Database): Promise<string> {
    const id = randomUUID();
    await db
      .insertInto('workspaces')
      .values({
        id,
        name: fixtureWorkspaceName(id),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute();
    return id;
  }

  private async insertMember(
    db: Database,
    workspaceId: string,
    userId: string,
    role: string,
  ): Promise<void> {
    await db
      .insertInto('workspace_members')
      .values({
        id: randomUUID(),
        workspace_id: workspaceId,
        user_id: userId,
        role,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute();
  }

  async cleanup(): Promise<void> {
    if (this.workspaces.length) {
      await this.db.deleteFrom('workspaces').where('id', 'in', this.workspaces).execute();
    }
    if (this.users.length) {
      await this.db.deleteFrom('users').where('id', 'in', this.users).execute();
    }
  }
}
