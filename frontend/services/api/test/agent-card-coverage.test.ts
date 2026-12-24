import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { words, type ChangePreview } from '../src/changes/kind.ts';
import { CHANGE_KINDS, changeKinds, type ChangeKind } from '../src/changes/kinds.ts';
import { cardCoverage } from './card-coverage-cases.ts';
import { kindCases, type TabledKind } from './change-kind-cases.ts';
import { SiteFixtures } from './site-health-fixtures.ts';
import { testConfig, testDatabase } from './support.ts';

const config = testConfig();
const db = testDatabase(config);
const fixtures = new SiteFixtures(db);
const table = kindCases(db, fixtures);
const coverage = cardCoverage(db, fixtures);

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

type Leaf = Readonly<{ path: string; value: unknown }>;
const nodeSchema = z.looseObject({
  $ref: z.string().optional(),
  type: z.union([z.string(), z.array(z.string())]).optional(),
  anyOf: z.array(z.unknown()).optional(),
  oneOf: z.array(z.unknown()).optional(),
  allOf: z.array(z.unknown()).optional(),
  items: z.unknown().optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
  additionalProperties: z.unknown().optional(),
});
const childOf = (path: string, key: string) => (path ? `${path}.${key}` : key);

function schemaPaths(raw: unknown, definitions: Record<string, unknown>, path = ''): string[] {
  const node = nodeSchema.parse(raw);
  const below = (child: unknown, at: string) => schemaPaths(child, definitions, at);
  if (node.$ref) return below(definitions[node.$ref.split('/').at(-1)!], path);
  const variants = [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])];
  if (variants.length) return variants.flatMap((variant) => below(variant, path));
  if (node.type === 'array') return below(node.items ?? {}, `${path}[]`);
  if (node.type !== 'object') return node.type === 'null' ? [] : [path];
  const open = z.looseObject({}).safeParse(node.additionalProperties);
  return [
    ...Object.entries(node.properties ?? {}).flatMap(([key, child]) =>
      below(child, childOf(path, key)),
    ),
    ...(open.success ? below(open.data, childOf(path, '*')) : []),
  ];
}

function writtenPaths(kind: ChangeKind) {
  const schema = nodeSchema.parse(
    z.toJSONSchema(changeKinds[kind].payload, { io: 'output', unrepresentable: 'any' }),
  );
  const definitions = z.record(z.string(), z.unknown()).parse(schema.$defs ?? {});
  return [...new Set(schemaPaths(schema, definitions))];
}

function leaves(value: unknown, known: ReadonlySet<string>, path = ''): Leaf[] {
  if (Array.isArray(value)) return value.flatMap((item) => leaves(item, known, `${path}[]`));
  if (typeof value !== 'object' || value === null) return [{ path, value }];
  return Object.entries(value).flatMap(([key, child]) => {
    const wildcard = childOf(path, '*');
    return leaves(child, known, known.has(wildcard) ? wildcard : childOf(path, key));
  });
}

const cardText = ({ title, rows, spend }: ChangePreview) =>
  [title, ...rows.map((row) => `${row.label}: ${row.value}`), spend ?? ''].join('\n');
const written = ({ value }: Leaf) => value !== null && value !== undefined && value !== '';
const legible = ({ value }: Leaf) => typeof value === 'string' || typeof value === 'number';
const shows = (card: string, { value }: Leaf) =>
  card.includes(String(value)) || card.includes(words(String(value)));

function arranged(kind: ChangeKind) {
  const own = coverage[kind].arrange;
  return own ? own() : table[kind as TabledKind].arrange();
}

async function cards(kind: ChangeKind, known: ReadonlySet<string>) {
  const { scope, payload } = await arranged(kind);
  const payloads = (await coverage[kind].payloads?.({ scope, payload })) ?? [payload];
  const context = { db, config, workspaceId: scope.workspaceId, projectId: scope.projectId };
  const actor = {
    kind: 'member',
    workspaceId: scope.workspaceId,
    userId: scope.userId,
    role: 'owner',
    scopes: 'all',
  } as const;
  const staged = [];
  for (const proposed of payloads) {
    const change = { id: randomUUID(), projectId: scope.projectId };
    const stage = await changeKinds[kind].stage(context, actor, change, proposed); // NOSONAR
    staged.push({ card: cardText(stage.preview), leaves: leaves(stage.payload, known) });
  }
  return staged;
}

it.each(CHANGE_KINDS)(
  '%s shows every field its confirm writes, or says why one is not on the card',
  async (kind) => {
    const paths = writtenPaths(kind);
    const staged = await cards(kind, new Set(paths));
    const shown = coverage[kind].shown ?? {};
    const problems = paths.flatMap((path) => {
      const expected = shown[path];
      if (typeof expected === 'object') return [];
      const values = staged.flatMap(({ card, leaves: found }) =>
        found.filter((leaf) => leaf.path === path && written(leaf)).map((leaf) => ({ card, leaf })),
      );
      if (!values.length) return [`${path}: no case writes it`];
      if (expected !== undefined)
        return values.some(({ card }) => card.includes(expected))
          ? []
          : [`${path}: no card says “${expected}”`];
      const hidden = values.filter(({ card, leaf }) => !legible(leaf) || !shows(card, leaf));
      return hidden.map(({ leaf }) => `${path}: ${JSON.stringify(leaf.value)} is not on the card`);
    });
    const card = staged.map((item) => item.card).join('\n---\n');
    expect({ problems, card: problems.length ? card : '' }).toEqual({ problems: [], card: '' });
    expect(Object.keys(shown).filter((path) => !paths.includes(path))).toEqual([]);
  },
);
