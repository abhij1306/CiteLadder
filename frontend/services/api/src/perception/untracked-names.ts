import { countedMatches, normalizeAlias } from '../analysis/aliases.ts';
import type { PerceptionPolicy } from '../config/perception.ts';
import type { PerceptionPackage } from './passages.ts';

export type UntrackedName = { name: string; name_key: string };

export type NameDropReason =
  | 'names_missing'
  | 'name_not_found'
  | 'name_too_long'
  | 'name_tracked'
  | 'name_duplicate'
  | 'name_limit';

type Tracked = readonly { name: string; aliases: readonly string[] }[];

type Spellings = { names: string[]; keys: ReadonlySet<string> };
const spellings = new WeakMap<Tracked[number], Spellings>();
function spellingsOf(entity: Tracked[number]): Spellings {
  let found = spellings.get(entity);
  if (!found) {
    const names = [entity.name, ...entity.aliases].filter(Boolean);
    found = { names, keys: new Set(names.map(normalizeAlias)) };
    spellings.set(entity, found);
  }
  return found;
}

export function isTracked(name: string, tracked: Tracked): boolean {
  const key = normalizeAlias(name);
  const named = [name];
  return tracked.some((entity) => {
    const { names, keys } = spellingsOf(entity);
    return (
      keys.has(key) ||
      countedMatches(names, name).length > 0 ||
      names.some((alias) => countedMatches(named, alias).length > 0)
    );
  });
}

export function untrackedNames(input: {
  pkg: PerceptionPackage;
  names: readonly string[] | undefined;
  tracked: Tracked;
  policy: Pick<PerceptionPolicy, 'max_untracked_names_per_answer' | 'max_untracked_name_chars'>;
}): { names: UntrackedName[] | null; drops: Partial<Record<NameDropReason, number>> } {
  const drops: Partial<Record<NameDropReason, number>> = {};
  const drop = (reason: NameDropReason) => {
    drops[reason] = (drops[reason] ?? 0) + 1;
  };
  if (input.names === undefined) {
    drop('names_missing');
    return { names: null, drops };
  }
  const passages = input.pkg.entities.flatMap((entity) => entity.spans.map((span) => span.text));
  const seen = new Set<string>();
  const names: UntrackedName[] = [];
  for (const raw of input.names) {
    const name = raw.trim();
    const key = normalizeAlias(name);
    if (Array.from(name).length > input.policy.max_untracked_name_chars) drop('name_too_long');
    else if (!key || !passages.some((text) => countedMatches([name], text).length > 0))
      drop('name_not_found');
    else if (isTracked(name, input.tracked)) drop('name_tracked');
    else if (seen.has(key)) drop('name_duplicate');
    else if (names.length >= input.policy.max_untracked_names_per_answer) drop('name_limit');
    else {
      seen.add(key);
      names.push({ name, name_key: key });
    }
  }
  return { names, drops };
}
