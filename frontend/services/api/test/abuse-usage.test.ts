import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { budget, spendBudget } from '../src/abuse/usage.ts';
import { Fixtures, testDatabase } from './support.ts';

const db = testDatabase(),
  fixtures = new Fixtures(db);
const before = new Date('2026-01-01T12:59:59.950Z'),
  after = new Date('2026-01-01T13:00:00.050Z');
afterAll(async () => {
  await db
    .deleteFrom('usage_windows')
    .where('operation', '=', 'bulk_import')
    .where('window_started_at', 'in', [
      new Date('2026-01-01T12:00:00.000Z'),
      new Date('2026-01-01T13:00:00.000Z'),
    ])
    .execute();
  await fixtures.cleanup();
  await db.destroy();
});
it('never caps the development workspace, and caps every other workspace', async () => {
  const calls = budget('agent_provider_call', {});
  const developer = await fixtures.user(),
    email = `${developer}@dev.example.test`;
  await db.updateTable('users').set({ email, role: 'admin' }).where('id', '=', developer).execute();
  const dev = await fixtures.ownedWorkspace(developer),
    other = await fixtures.ownedWorkspace(await fixtures.user());
  const settings = { DEV_LOGIN_EMAIL: email };
  await spendBudget(db, calls, dev, { amount: calls.limit + 5, settings });
  await spendBudget(db, calls, other, { amount: calls.limit, settings });
  await expect(spendBudget(db, calls, other, { settings })).rejects.toMatchObject({ status: 429 });
});
it('atomically admits five per fixed window and rejects oversized first consumption', async () => {
  const imports = budget('bulk_import', { ABUSE_BULK_IMPORT_LIMIT: '5' });
  const subject = randomUUID();
  const attempt = (at: Date) =>
    spendBudget(db, imports, subject, { at }).then(
      () => true,
      () => false,
    );
  expect(
    (await Promise.all(Array.from({ length: 12 }, () => attempt(before)))).filter(Boolean),
  ).toHaveLength(5);
  expect(
    (await Promise.all(Array.from({ length: 6 }, () => attempt(after)))).filter(Boolean),
  ).toHaveLength(5);
  const other = randomUUID();
  await expect(spendBudget(db, imports, other, { amount: 6, at: before })).rejects.toMatchObject({
    status: 429,
  });
  await spendBudget(db, imports, other, { amount: 5, at: before });
});
