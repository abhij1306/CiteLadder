import { type KyselyPlugin, sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.ts';
import { frozenSettings } from '../src/audits/audit-row.ts';
import { sessionToken, testConfig, TEST_SESSION_COOKIE } from './support.ts';
import { prompt, promptSet } from './prompt-fixtures.ts';
import { frozen, route, visibilityReads } from './visibility-read-support.ts';

const reads = visibilityReads();
const { db, fixtures } = reads;
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const SHOE = 'Frozen shelf shoe';
const measurement = (id: string) => ({
  prompt_target_ids: [],
  targets: [
    {
      kind: 'product',
      id,
      category: null,
      products: [
        {
          id,
          name: SHOE,
          brand: 'Acme',
          canonical_url: 'https://acme.example/shoe',
          sku: '',
          gtin: '',
          mpn: '',
          page_urls: [],
          price: 12.5,
          currency: 'USD',
          attributes: {},
          field_sources: { price: { kind: 'shopify' } },
        },
      ],
      approved_competitors: [],
    },
  ],
});
const PRODUCT = '99999999-9999-4999-8999-999999999999';

describe('a run that froze products', () => {
  it('reads the same as one without them, and its reads never load the products', async () => {
    const tenant = await fixtures.tenant();
    const promptId = await prompt(db, await promptSet(db, tenant.projectId), 'Which shoe is best?');
    const run = async (day: number) => {
      const auditId = await reads.measuredRun(tenant, `2026-03-0${day}T10:00:00Z`, {
        brand_mention_rate: 1,
      });
      const { taskId } = await fixtures.execution(tenant, {
        auditId,
        promptId,
        answerText: 'Acme Corp is a safe pick.',
        analysis: { brandMentioned: true, brandFirstOffset: 0 },
      });
      return { auditId, taskId };
    };
    const before = await run(1);
    const { auditId, taskId } = await run(2);

    const loaded: string[] = [];
    const recorder: KyselyPlugin = {
      transformQuery: ({ node }) => node,
      transformResult({ result }) {
        loaded.push(JSON.stringify(result.rows));
        return Promise.resolve(result);
      },
    };
    const config = testConfig();
    const app = createApp(config, db.withPlugin(recorder));
    const cookie = `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: tenant.userId, ver: 0 })}`;
    const paths = [
      '',
      '/matrix',
      '/topics',
      '/prompts',
      '/trends',
      '/perception',
      '/accuracy',
      '/evidence',
      '/fanout',
      '/markets',
      `/prompts/${promptId}/history`,
    ].map((path) => route(tenant, path));
    paths.push(
      `/api/v1/audits/${auditId}`,
      `/api/v1/audits/${auditId}/export.csv`,
      `/api/v1/audits/${auditId}/export.md`,
      `/api/v1/executions/${taskId}`,
      `/api/v1/projects/${tenant.projectId}/opportunities`,
    );
    const answers = () =>
      Promise.all(
        paths.map(async (path) => {
          const response = await app.request(path, { headers: { cookie } });
          const body = (await response.text()).replace(/"as_of":"[^"]*"/u, '');
          return [path, response.status, body] as const;
        }),
      );
    const plain = await answers();
    expect(plain.map(([path, status]) => [path, status])).toEqual(paths.map((path) => [path, 200]));

    await db
      .updateTable('audits')
      .set((eb) => ({
        configuration: eb.cast<string>(
          eb.val(
            JSON.stringify({ ...Object(frozen()), commerce_measurement: measurement(PRODUCT) }),
          ),
          'jsonb',
        ),
      }))
      .where('id', 'in', [before.auditId, auditId])
      .execute();
    loaded.length = 0;
    expect(await answers()).toEqual(plain);
    expect(loaded.join('\n')).toContain(auditId);
    expect(loaded.join('\n')).not.toContain(SHOE);
  });

  it('has settings that are no object read as they are stored', async () => {
    const stored = [[], 'text', null, { commerce_measurement: [] }, { commerce_measurement: null }];
    const { rows } = await sql<{ configuration: unknown }>`
      SELECT ${frozenSettings('configuration')}
      FROM jsonb_array_elements(${JSON.stringify(stored)}::jsonb) AS held(configuration)`.execute(
      db,
    );
    expect(rows.map((row) => row.configuration)).toEqual(stored);
  });
});
