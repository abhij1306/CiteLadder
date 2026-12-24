import { DENSE_SCRIPT } from '../analysis/aliases.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { record, strings } from '../db/json.ts';
import type { ProjectScope } from '../projects/brand-profile.ts';

const {
  min_token_chars: MIN_TOKEN,
  min_dense_token_chars: MIN_DENSE_TOKEN,
  stopwords,
  business_context_fields: CONTEXT_FIELDS,
} = policy.prompts.binding;
const STOPWORDS = new Set(stopwords);
const WORDS = new Intl.Segmenter(undefined, { granularity: 'word' });

export type BindingFailure = 'off_topic' | 'vocabulary_empty';
export type Vocabulary = { tokens: ReadonlySet<string>; phrases: ReadonlySet<string> };

function normalize(text: string): string {
  const folded = text
    .normalize('NFKD')
    .replaceAll(/[\u0300-\u036f]/gu, '')
    .normalize('NFC')
    .toLowerCase();
  return [...WORDS.segment(folded)]
    .filter((segment) => segment.isWordLike)
    .flatMap((segment) => segment.segment.split(/[^\p{L}\p{N}\p{M}]+/u))
    .filter(Boolean)
    .join(' ');
}

const eligible = (token: string) =>
  token.length >= (DENSE_SCRIPT.test(token) ? MIN_DENSE_TOKEN : MIN_TOKEN) && !STOPWORDS.has(token);

function stem(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && token.endsWith('ie')) return `${token.slice(0, -2)}y`;
  if (
    token.length > 4 &&
    token.endsWith('es') &&
    ('sxz'.includes(token.slice(-3, -2)) || ['ch', 'sh'].includes(token.slice(-4, -2)))
  )
    return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
}

export function bindingTokens(text: string): Set<string> {
  return new Set(tokensOf(text).map(stem));
}

export function sharedTokens(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const token of a) if (b.has(token)) count += 1;
  return count;
}

function tokensOf(text: string): string[] {
  const normalized = normalize(text);
  return normalized ? normalized.split(' ').filter(eligible) : [];
}

function phraseOf(text: string): string {
  const normalized = normalize(text);
  return normalized.includes(' ') ? normalized : '';
}

function hostLabels(host: string): string[] {
  const bare = host.trim().toLowerCase().split('://').at(-1)!.split('/')[0]!.split(':')[0]!;
  return bare.split('.').filter(Boolean);
}

function buildVocabulary(input: {
  names?: readonly string[];
  hosts?: readonly string[];
  texts?: readonly string[];
}): Vocabulary {
  const tokens = new Set<string>();
  const phrases = new Set<string>();
  for (const value of [...(input.names ?? []), ...(input.texts ?? [])]) {
    bindingTokens(value).forEach((token) => tokens.add(token));
    const phrase = phraseOf(value);
    if (phrase) phrases.add(phrase);
  }
  for (const host of input.hosts ?? []) {
    hostLabels(host).forEach((label) => bindingTokens(label).forEach((token) => tokens.add(token)));
  }
  return { tokens, phrases };
}

export function bindingFailure(
  text: string,
  vocabulary: Vocabulary,
  topicText = '',
): BindingFailure | null {
  if (vocabulary.tokens.size === 0 && vocabulary.phrases.size === 0) return 'vocabulary_empty';
  const topic = topicText.trim() ? buildVocabulary({ texts: [topicText] }) : null;
  const normalized = normalize(text);
  const hasToken = (token: string) =>
    vocabulary.tokens.has(token) || (topic?.tokens.has(token) ?? false);
  if (normalized.split(' ').some((token) => eligible(token) && hasToken(stem(token)))) return null;
  const padded = ` ${normalized} `;
  for (const phrases of [vocabulary.phrases, topic?.phrases ?? []])
    for (const phrase of phrases) if (padded.includes(` ${phrase} `)) return null;
  return 'off_topic';
}

function businessContextValues(
  context: Record<string, unknown>,
  excluded: readonly string[],
): string[] {
  return CONTEXT_FIELDS.filter((field) => !excluded.includes(field)).flatMap((field) => {
    const raw = context[field];
    const candidates = Array.isArray(raw) ? raw : [raw];
    return candidates.flatMap((value) => {
      if (typeof value === 'string') return [value];
      return Array.isArray(value) ? strings(value) : [];
    });
  });
}

export async function loadVocabulary(
  db: Database,
  { workspaceId, projectId }: ProjectScope,
  excluded: readonly string[] = [],
): Promise<Vocabulary> {
  const [brand, domains, topics] = await Promise.all([
    db
      .selectFrom('brands')
      .leftJoin('brand_profiles', (join) =>
        join
          .onRef('brand_profiles.brand_id', '=', 'brands.id')
          .onRef('brand_profiles.workspace_id', '=', 'brands.workspace_id'),
      )
      .select([
        'brands.id',
        'brands.name',
        'brand_profiles.products_services',
        'brand_profiles.business_context',
        'brand_profiles.description',
        'brand_profiles.positioning',
        'brand_profiles.target_audience',
      ])
      .where('brands.workspace_id', '=', workspaceId)
      .where('brands.project_id', '=', projectId)
      .executeTakeFirst(),
    db
      .selectFrom('owned_domains')
      .select('domain')
      .where('workspace_id', '=', workspaceId)
      .where('project_id', '=', projectId)
      .execute(),
    db
      .selectFrom('topics')
      .select(['name', 'description'])
      .where('workspace_id', '=', workspaceId)
      .where('project_id', '=', projectId)
      .execute(),
  ]);
  const names: string[] = [];
  const texts: string[] = topics.flatMap((topic) => [topic.name, topic.description]);
  if (brand !== undefined) {
    const aliases = await db
      .selectFrom('brand_aliases')
      .select('alias')
      .where('workspace_id', '=', workspaceId)
      .where('brand_id', '=', brand.id)
      .execute();
    names.push(brand.name, ...aliases.map((row) => row.alias));
    texts.push(
      ...strings(brand.products_services),
      ...businessContextValues(record(brand.business_context), excluded),
      brand.description ?? '',
      brand.positioning ?? '',
      brand.target_audience ?? '',
    );
  }
  return buildVocabulary({ names, hosts: domains.map((row) => row.domain), texts });
}

export async function unmatchedPrompts(
  db: Database,
  scope: ProjectScope,
  rows: readonly Readonly<{ text: string; topic: string }>[],
): Promise<number[]> {
  const vocabulary = await loadVocabulary(db, scope);
  return rows.flatMap((row, index) =>
    row.text && bindingFailure(row.text, vocabulary, row.topic) !== null ? [index] : [],
  );
}
