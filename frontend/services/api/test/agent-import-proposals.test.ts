import { createHash, randomUUID } from 'node:crypto';
import type { KyselyPlugin } from 'kysely';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { catalogItemsAsync } from '../src/commerce/catalog-read.ts';
import { changeKinds } from '../src/changes/kinds.ts';
import { budget } from '../src/abuse/usage.ts';
import { policy } from '../src/config.ts';
import { proposeChange } from '../src/agent/change-proposals.ts';
import { decideProposal } from '../src/agent/proposal-outcomes.ts';
import { readChat } from '../src/agent/reads.ts';
import type { Json, Scope } from '../src/agent/contracts.ts';
import { importPrompts, promptImport } from '../src/prompts/prompts.ts';
import { AgentFixtures, scripted, text, toolUse } from './agent-support.ts';
import { auditTenant } from './audit-fixtures.ts';
import { promptSet } from './prompt-fixtures.ts';
import { importCatalog } from './commerce-support.ts';
import { whileComputeIsBusy } from './busy-compute.ts';
import { testConfig, testDatabase } from './support.ts';

const config = testConfig();
const db = testDatabase(config);
const fixtures = new AgentFixtures(db);

const limits: { import_catalog_products_max: number } = policy.commerce;
const catalogMax = limits.import_catalog_products_max;
const reading: { alone_min_chars: number; timeout_ms: number } = policy.commerce.catalog_read;
const { alone_min_chars, timeout_ms } = reading;
beforeAll(async () => {
  await catalogItemsAsync({ format: 'csv', content: 'title,brand\nAsh,Acme' });
});
afterEach(() => {
  limits.import_catalog_products_max = catalogMax;
  Object.assign(reading, { alone_min_chars, timeout_ms });
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const UNREADABLE = 'The catalog is too large or too complex to read';

async function tenant() {
  const t = await auditTenant(db, fixtures);
  const scope: Scope = { workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId };
  fixtures.scopes.push(scope);
  return { ...t, scope };
}

async function proposed(scope: Scope, calls: { kind: string; payload: Json }[]) {
  const { run, lease } = await fixtures.claimed(scope, { message: 'Import the attached file.' });
  const results: string[] = [];
  await fixtures
    .runtime(
      scope,
      scripted(
        [
          ...calls.map((call, index) => [toolUse('propose_change', call, `call_${index}`)]),
          [text('Confirm it below.')],
        ],
        (request, ordinal) => {
          if (ordinal > 1) {
            const last = JSON.parse(JSON.stringify(request.messages.at(-1)));
            results.push(
              ...last.content.flatMap((block: { type: string; content?: string }) =>
                block.type === 'tool_result' ? [block.content ?? ''] : [],
              ),
            );
          }
          return Promise.resolve();
        },
      ),
    )
    .execute(lease);
  const chat = await readChat(db, scope, run.chat_id);
  const answer = chat.messages.at(-1)!;
  const confirm = (index: number, database = db) =>
    decideProposal(database, config, {
      scope,
      ref: { chatId: run.chat_id, messageId: answer.id, index },
      decision: 'confirm',
    });
  return { proposals: answer.proposals, results, confirm };
}

const promptTexts = async (setId: string) =>
  (
    await db
      .selectFrom('prompts')
      .select('text')
      .where('prompt_set_id', '=', setId)
      .orderBy('text')
      .execute()
  ).map((row) => row.text);

async function setRole(scope: Scope, role: string) {
  await db
    .updateTable('workspace_members')
    .set({ role })
    .where('user_id', '=', scope.userId)
    .where('workspace_id', '=', scope.workspaceId)
    .execute();
}

const bulkImportsSpent = async (workspaceId: string) =>
  (
    await db
      .selectFrom('usage_windows')
      .select('count')
      .where('operation', '=', budget('bulk_import', process.env).operation)
      .where('subject_hash', '=', createHash('sha256').update(workspaceId).digest('hex'))
      .execute()
  ).reduce((sum, row) => sum + row.count, 0);

const refusedNow = (reason: string) =>
  `This change would be refused now: ${reason}. Correct it, or tell the person why it cannot be made.`;

it('previews a prompt import with its skips without writing, refuses another workspace’s set and imports through the owner on confirm', async () => {
  const t = await tenant();
  const stranger = await tenant();
  const otherProjectSet = await promptSet(db, await fixtures.project(t.workspaceId));
  const grip = 'Which trail running shoes grip best in mud?';
  const light = 'Which running shoes are lightest for racing?';
  const rows: Json[] = [
    { text: grip, topic: 'Trail' },
    { text: 'Which running shoes suit road use?' },
    { text: light, persona: 'Racer' },
    { text: grip },
    { text: '  ' },
  ];
  const { proposals, results, confirm } = await proposed(t.scope, [
    { kind: 'import_prompts', payload: { prompt_set_id: stranger.setId, prompts: rows } },
    { kind: 'import_prompts', payload: { prompt_set_id: otherProjectSet, prompts: rows } },
    { kind: 'import_prompts', payload: { prompt_set_id: t.setId, prompts: rows } },
  ]);
  expect(results.slice(0, 2)).toEqual([
    refusedNow('Prompt set not found'),
    refusedNow('Prompt set not found'),
  ]);
  expect(proposals).toEqual([
    {
      kind: 'change',
      index: 0,
      title: 'Import 2 prompts',
      rows: [
        { label: 'Prompt set', value: 'Set' },
        { label: 'Rows given', value: '5' },
        { label: 'Skipped, already tracked or repeated', value: '2' },
        { label: 'Skipped, no prompt text', value: '1' },
        { label: 'Prompt', value: `${grip} (topic: Trail)` },
        { label: 'Prompt', value: `${light} (persona: Racer)` },
      ],
      spend: null,
      opens: null,
      outcome: 'open',
      refusal: null,
    },
  ]);
  expect(await promptTexts(t.setId)).toEqual(['Which running shoes suit road use?']);
  expect(await bulkImportsSpent(t.workspaceId)).toBe(0);

  await confirm(0);
  expect(await promptTexts(t.setId)).toEqual([light, 'Which running shoes suit road use?', grip]);
  expect(await bulkImportsSpent(t.workspaceId)).toBe(1);
  expect(await promptTexts(stranger.setId)).toEqual(['Which running shoes suit road use?']);
  expect(
    await db.selectFrom('topics').select('name').where('project_id', '=', t.projectId).execute(),
  ).toEqual([{ name: 'Trail' }]);
});

it('flags an imported row outside the project’s topic instead of refusing it', async () => {
  const t = await tenant();
  const { proposals, results } = await proposed(t.scope, [
    {
      kind: 'import_prompts',
      payload: {
        prompt_set_id: t.setId,
        prompts: [{ text: 'Which running shoes suit wide feet?' }, { text: 'What is a mortgage?' }],
      },
    },
    {
      kind: 'import_prompts',
      payload: {
        prompt_set_id: t.setId,
        prompts: [{ text: 'Which running shoes suit road use?' }],
      },
    },
  ]);
  expect(results[1]).toBe(
    refusedNow('Every row is already there or invalid, so nothing would be imported'),
  );
  expect(proposals).toEqual([
    expect.objectContaining({
      title: 'Import 2 prompts',
      rows: expect.arrayContaining([
        { label: 'Prompt', value: 'What is a mortgage?', flagged: true },
        { label: 'Prompt', value: 'Which running shoes suit wide feet?' },
      ]),
    }),
  ]);
});

it('refuses facts without the fact-checking flag, then previews duplicates and invalid rows and imports drafts on confirm', async () => {
  const t = await tenant();
  const slack = 'Acme Running integrates with Slack.';
  const payload = {
    rows: [
      { topic: 'Integrations', statement: slack, source_url: null },
      { topic: 'weather', statement: 'It rains a lot.', source_url: null },
      { topic: 'integrations', statement: ` ${slack.toUpperCase()} `, source_url: '' },
    ],
  };
  const stageAs = async (role: string) => {
    await setRole(t.scope, role);
    const state = { proposals: [], steps: [] };
    const outcome = await proposeChange(
      db,
      config,
      { scope: t.scope, state },
      {
        kind: 'import_brand_facts',
        payload,
      },
    );
    return { refusal: outcome.ok ? null : outcome.text, staged: state.proposals.length };
  };
  expect(await stageAs('viewer')).toEqual({
    refusal: 'The person’s role cannot make this change. Tell them instead of proposing it.',
    staged: 0,
  });
  expect(await stageAs('owner')).toEqual({ refusal: null, staged: 1 });
  const { proposals, confirm } = await proposed(t.scope, [{ kind: 'import_brand_facts', payload }]);
  expect(proposals).toEqual([
    {
      kind: 'change',
      index: 0,
      title: 'Import 1 fact as drafts',
      rows: [
        { label: 'Rows given', value: '3' },
        { label: 'Skipped, already a fact', value: '1' },
        { label: 'Rejected', value: '1' },
        { label: 'Rejected row', value: expect.stringMatching(/^Row 2: Topic must be one of: /u) },
        { label: 'Fact', value: `${slack} (integrations)` },
      ],
      spend: null,
      opens: null,
      outcome: 'open',
      refusal: null,
    },
  ]);
  const facts = () =>
    db
      .selectFrom('brand_facts')
      .select(['topic', 'statement', 'status'])
      .where('workspace_id', '=', t.workspaceId)
      .where('project_id', '=', t.projectId)
      .execute();
  expect(await facts()).toEqual([]);

  await confirm(0);
  expect(await facts()).toEqual([{ topic: 'integrations', statement: slack, status: 'draft' }]);
});

it('holds no transaction open while a catalog waits to be read', async () => {
  const t = await tenant();
  const catalogOf = (name: string) => ({
    source: 'csv',
    filename: 'products.csv',
    content: `title,brand,link\n${name},Acme,https://shop.example/${name}`,
  });
  const { confirm } = await proposed(t.scope, [
    { kind: 'import_catalog', payload: catalogOf('trail') },
  ]);
  const actor = {
    kind: 'member',
    workspaceId: t.workspaceId,
    userId: t.userId,
    role: 'owner',
    scopes: 'all',
  } as const;
  reading.timeout_ms = 1;
  const read = await whileComputeIsBusy((database) =>
    Promise.allSettled([
      changeKinds.import_catalog.stage(
        { ...t.scope, db: database, config },
        actor,
        { id: randomUUID(), projectId: t.projectId },
        catalogOf('road'),
      ),
      confirm(0, database),
    ]),
  );
  const refused = { status: 'rejected', reason: expect.objectContaining({ message: UNREADABLE }) };
  expect(read).toEqual([refused, refused]);
});

it('records why a confirm was refused when its catalog cannot be read', async () => {
  const t = await tenant();
  const { confirm } = await proposed(t.scope, [
    {
      kind: 'import_catalog',
      payload: { source: 'csv', filename: 'products.csv', content: 'title,brand\nAsh,Acme' },
    },
  ]);
  Object.assign(reading, { alone_min_chars: 0, timeout_ms: 1 });
  await expect(confirm(0)).rejects.toThrow(UNREADABLE);
  Object.assign(reading, { alone_min_chars, timeout_ms });
  const outcomes = () =>
    db
      .selectFrom('agent_proposal_outcomes')
      .select(['state', 'reason'])
      .where('workspace_id', '=', t.workspaceId)
      .orderBy('created_at')
      .execute();
  expect(await outcomes()).toEqual([{ state: 'refused', reason: UNREADABLE }]);
  await confirm(0);
  expect((await outcomes()).at(-1)).toMatchObject({ state: 'executed' });
});

it('previews new and rejected products and applies them on confirm', async () => {
  const t = await tenant();
  const payload = {
    source: 'csv',
    filename: 'products.csv',
    content: [
      'title,brand,price,currency,link,category',
      'Trail Runner,Acme,120.00,USD,https://shop.example/trail-runner,Footwear',
      'Road Runner,Acme,89.50,USD,https://shop.example/road-runner,Footwear',
      ',Acme,10,USD,https://shop.example/untitled,Accessories',
    ].join('\n'),
  };
  const content = 'a'.repeat(policy.commerce.import_max_bytes + 1);
  const large = await proposed(t.scope, [
    { kind: 'import_catalog', payload: { ...payload, content } },
  ]);
  expect(JSON.stringify(large.results)).toContain('The file is larger than the 2 MB limit');
  const { proposals, confirm } = await proposed(t.scope, [{ kind: 'import_catalog', payload }]);
  expect(proposals).toEqual([
    {
      kind: 'change',
      index: 0,
      title: 'Import 2 products into the catalog',
      rows: [
        { label: 'File', value: 'products.csv' },
        { label: 'Format', value: 'csv' },
        { label: 'New', value: '2' },
        { label: 'Rejected', value: '1' },
        { label: 'Rejected row', value: expect.stringMatching(/^Row 4: /u) },
        {
          label: 'New product',
          value:
            'Road Runner\ncanonical url: https://shop.example/road-runner\nbrand: Acme\nprice: 89.50\ncurrency: USD\ncategories: Footwear',
        },
        {
          label: 'New product',
          value:
            'Trail Runner\ncanonical url: https://shop.example/trail-runner\nbrand: Acme\nprice: 120.00\ncurrency: USD\ncategories: Footwear',
        },
      ],
      spend: null,
      opens: null,
      outcome: 'open',
      refusal: null,
    },
  ]);
  const products = () =>
    db
      .selectFrom('commerce_products')
      .select('name')
      .where('workspace_id', '=', t.workspaceId)
      .where('project_id', '=', t.projectId)
      .orderBy('name')
      .execute();
  const staged = () =>
    db
      .selectFrom('commerce_csv_imports')
      .select('id')
      .where('workspace_id', '=', t.workspaceId)
      .where('project_id', '=', t.projectId)
      .execute();
  expect(await products()).toEqual([]);
  expect(await staged()).toEqual([]);

  await confirm(0);
  expect(await products()).toEqual([{ name: 'Road Runner' }, { name: 'Trail Runner' }]);
  expect(await staged()).toHaveLength(1);
  const again = await proposed(t.scope, [{ kind: 'import_catalog', payload }]);
  expect(again.results).toEqual([
    refusedNow('This exact file was already imported into the catalog'),
  ]);

  const changed = await proposed(t.scope, [
    {
      kind: 'import_catalog',
      payload: { ...payload, content: payload.content.replace('89.50', '1.00') },
    },
  ]);
  expect(changed.proposals).toMatchObject([
    {
      title: 'Import 1 product into the catalog',
      rows: [
        { label: 'File', value: 'products.csv' },
        { label: 'Format', value: 'csv' },
        { label: 'Updated', value: '1' },
        { label: 'Unchanged', value: '1' },
        { label: 'Rejected', value: '1' },
        { label: 'Rejected row', value: expect.stringMatching(/^Row 4: /u) },
        { label: 'Updated product', value: 'Road Runner' },
        { label: 'price, now', value: '89.50' },
        { label: 'price, after', value: '1.00' },
      ],
    },
  ]);
});

it('lists every prompt of an import and every fact of another, with nothing summed up', async () => {
  const t = await tenant();
  const texts = Array.from(
    { length: 30 },
    (_, index) => `Which running shoes suit runner ${index}?`,
  );
  const statements = Array.from({ length: 30 }, (_, index) => `Acme sells running shoe ${index}.`);
  const { proposals } = await proposed(t.scope, [
    {
      kind: 'import_prompts',
      payload: { prompt_set_id: t.setId, prompts: texts.map((prompt) => ({ text: prompt })) },
    },
    {
      kind: 'import_brand_facts',
      payload: {
        rows: statements.map((statement) => ({ topic: 'company', statement, source_url: null })),
      },
    },
  ]);
  const shown = (index: number, label: string) => {
    const proposal = proposals[index];
    return proposal?.kind === 'change'
      ? proposal.rows.filter((row) => row.label === label).map((row) => row.value)
      : [];
  };
  expect(shown(0, 'Prompt').toSorted()).toEqual(texts.toSorted());
  expect(shown(1, 'Fact')).toEqual(statements.map((statement) => `${statement} (company)`));
});

it('shows an import that changes only a variant’s link and GTIN, or only the number of images', async () => {
  const t = await tenant();
  const feed = (variant: { link: string; gtin: string; images: string }) => ({
    kind: 'import_catalog',
    payload: {
      source: 'merchant_center',
      filename: 'feed.xml',
      content: `<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel><item>
        <g:id>TR-1</g:id><g:item_group_id>TR</g:item_group_id><g:title>Trail Runner</g:title>
        <g:brand>Acme</g:brand><g:price>120.00 USD</g:price><g:gtin>${variant.gtin}</g:gtin>
        <g:link>${variant.link}</g:link><g:image_link>https://shop.example/1.png</g:image_link>
        ${variant.images}</item></channel></rss>`,
    },
  });
  const first = {
    link: 'https://shop.example/trail?size=8',
    gtin: '4006381333931',
    images: '',
  };
  await (await proposed(t.scope, [feed(first)])).confirm(0);
  const rows = async (variant: typeof first) => {
    const [proposal] = (await proposed(t.scope, [feed(variant)])).proposals;
    return proposal?.kind === 'change' ? proposal.rows.map((row) => row.value).join('\n') : '';
  };
  const relinked = await rows({
    ...first,
    link: 'https://shop.example/trail?size=9',
    gtin: '9780201379624',
  });
  expect(relinked).toContain('Trail Runner');
  expect(relinked).toContain('GTIN 9780201379624');
  expect(relinked).toContain('https://shop.example/trail?size=9');
  const pictured = await rows({
    ...first,
    images: '<g:additional_image_link>https://shop.example/2.png</g:additional_image_link>',
  });
  expect(pictured).toContain('Trail Runner\n1\n2');
});

it('shows a new description without reading the variants it leaves as they are', async () => {
  const t = await tenant();
  const link = 'https://shop.example/products/trail';
  const variants = ['Size 8', 'Size 9'].map((title) => ({ title, sku: `TR-${title}`, price: '9' }));
  const shop = { title: 'Trail', handle: 'trail', vendor: 'Acme', body_html: 'Old', variants };
  await importCatalog(
    db,
    t.scope,
    JSON.stringify({
      store: 'shop.example',
      pages: [JSON.stringify({ products: [shop] })],
    }),
    'shopify',
  );
  const loaded: string[] = [];
  const recorder: KyselyPlugin = {
    transformQuery: ({ node }) => node,
    transformResult({ result }) {
      loaded.push(JSON.stringify(result.rows));
      return Promise.resolve(result);
    },
  };
  const propose = async (content: string) => {
    const state: Parameters<typeof proposeChange>[2]['state'] = { proposals: [], steps: [] };
    const payload = { source: 'csv', filename: 'new.csv', content };
    const change = { kind: 'import_catalog', payload };
    await proposeChange(db.withPlugin(recorder), config, { scope: t.scope, state }, change);
    return state.proposals;
  };
  expect(await propose(`title,brand,description,link\nTrail,Acme,New,${link}`)).toMatchObject([
    {
      preview: {
        rows: [
          { label: 'File', value: 'new.csv' },
          { label: 'Format', value: 'csv' },
          { label: 'Updated', value: '1' },
          { label: 'Updated product', value: 'Trail' },
          { label: 'description, now', value: 'Old' },
          { label: 'description, after', value: 'New' },
        ],
      },
    },
  ]);
  expect(loaded.join('\n')).toContain('Trail');
  expect(loaded.join('\n')).not.toContain('Size 9');
});

it('reads only the products and prompts an import touches, however many the project holds', async () => {
  const t = await tenant();
  const shoe = (name: string, description: string, category = 'Shoes') =>
    `${name},Acme,${description},https://shop.example/${name},${category}`;
  const csv = (...rows: string[]) => ['title,brand,description,link,category', ...rows].join('\n');
  await importCatalog(
    db,
    t.scope,
    csv(shoe('Ash', 'Ash text'), shoe('Birch', 'Birch text'), shoe('Cedar', 'Cedar text')),
  );
  const prompts = (...texts: string[]) => ({ prompts: texts.map((prompt) => ({ text: prompt })) });
  const held = ['Which running shoes last longest?', 'Which running shoes are light?'];
  await importPrompts(db, t.scope, t.setId, promptImport.parse(prompts(...held)));
  const read: unknown[] = [];
  const recorder: KyselyPlugin = {
    transformQuery: ({ node }) => node,
    transformResult({ result }) {
      read.push(...result.rows.map((row) => row.description ?? row.text));
      return Promise.resolve(result);
    },
  };
  const state: Parameters<typeof proposeChange>[2]['state'] = { proposals: [], steps: [] };
  const propose = (kind: string, payload: Json) =>
    proposeChange(db.withPlugin(recorder), config, { scope: t.scope, state }, { kind, payload });

  const content = csv(shoe('Birch', 'Birch new', 'Boots'), shoe('Elm', 'Elm text'));
  expect(
    await propose('import_catalog', { source: 'csv', filename: 'two.csv', content }),
  ).toMatchObject({ ok: true });
  expect(state.proposals).toMatchObject([
    {
      preview: {
        rows: [
          { label: 'File', value: 'two.csv' },
          { label: 'Format', value: 'csv' },
          { label: 'New', value: '1' },
          { label: 'Updated', value: '1' },
          { label: 'Updated product', value: 'Birch' },
          { label: 'description, now', value: 'Birch text' },
          { label: 'description, after', value: 'Birch new' },
          { label: 'categories, now', value: 'Shoes' },
          { label: 'categories, after', value: 'Boots, Shoes' },
          { label: 'New product', value: expect.stringContaining('Elm text') },
        ],
      },
    },
  ]);
  expect(
    await propose('import_prompts', {
      prompt_set_id: t.setId,
      ...prompts(held[0]!, 'Which running shoes grip on ice?'),
    }),
  ).toMatchObject({ ok: true });
  expect(state.proposals.at(-1)).toMatchObject({
    preview: {
      rows: [
        { label: 'Prompt set', value: 'Set' },
        { label: 'Rows given', value: '2' },
        { label: 'Skipped, already tracked or repeated', value: '1' },
        { label: 'Prompt', value: 'Which running shoes grip on ice?' },
      ],
    },
  });
  expect(read).toContain('Birch text');
  expect(read).toContain('Which running shoes grip on ice?');
  expect(read).not.toContain(held[1]);
  expect(read).not.toContain('Ash text');
  expect(read).not.toContain('Cedar text');
});

it('says that a full catalog is why no product would be imported, with its limit', async () => {
  const t = await tenant();
  const csv = (name: string) => `title,brand\n${name},Acme`;
  await importCatalog(db, t.scope, csv('Ash'));
  limits.import_catalog_products_max = 1;
  const propose = async (name: string) =>
    (
      await proposed(t.scope, [
        {
          kind: 'import_catalog',
          payload: { source: 'csv', filename: `${name}.csv`, content: csv(name) },
        },
      ])
    ).results;
  expect(await propose('Elm')).toEqual([
    refusedNow('The catalog is full at 1 active product, so nothing would be imported'),
  ]);
  expect(await propose(' Ash')).toEqual([
    refusedNow('Every row is already there or invalid, so nothing would be imported'),
  ]);
});
