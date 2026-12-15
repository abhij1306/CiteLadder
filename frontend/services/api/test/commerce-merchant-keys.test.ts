import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';

import { merchantKey, namesHost } from '../src/commerce/shelf-read-sql.ts';
import { testDatabase } from './support.ts';

const db = testDatabase();

afterAll(async () => {
  await db.destroy();
});

describe('Merchant keys', () => {
  it('keys a host by the label left of its public suffix, in SQL and for owned stores', async () => {
    const hosts = ['us.puma.com', 'us.boden.com', 'www.amazon.co.uk', 'shop.app', 'ridge.com.au'];
    const keys = await Promise.all(
      hosts.map(async (host) => {
        const { rows } = await sql<{ key: string }>`SELECT ${merchantKey(
          sql`NULL::text`,
          sql`${host}::text`,
        )} AS key`.execute(db);
        return rows[0]?.key;
      }),
    );
    expect(keys).toEqual(['puma', 'boden', 'amazon', 'shop', 'ridge']);
    expect(
      hosts.map((host, index) =>
        namesHost(['Puma', 'Puma', 'Amazon', 'Shop', 'Ridge'][index]!, host),
      ),
    ).toEqual([true, false, true, true, true]);
  });
});
