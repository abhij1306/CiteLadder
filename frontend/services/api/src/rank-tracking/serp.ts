import type { RankAio } from '@citeladder/contracts/rank-tracking';
import { z } from 'zod';

import { isGoogleRedirect, normalizeDomain, redirectDomain } from '../analysis/domains.ts';
import { policy } from '../config.ts';
import { serpEngine } from '../search-surfaces/dataforseo.ts';
import { parseOverview } from '../search-surfaces/parsing.ts';
import { domain } from '../search-surfaces/payload.ts';

const rt = policy.rank_tracking;
const surface = policy.dataforseo.surface;

export type RankRoster = Readonly<{
  owned: ReadonlySet<string>;
  competitors: readonly Readonly<{ id: string; name: string; domains: ReadonlySet<string> }>[];
}>;

export type RankReading =
  | Readonly<{ kind: 'unreadable' }>
  | Readonly<{
      kind: 'read';
      position: number | null;
      url: string | null;
      aio: RankAio;
      competitors: {
        competitor_id: string;
        name: string;
        position: number | null;
        url: string | null;
      }[];
    }>;

const organicSchema = z.object({
  type: z.literal('organic'),
  rank_group: z.int().positive(),
  url: z.string().trim().min(1),
  domain: z.string().catch(''),
  breadcrumb: z.string().catch(''),
});
type Organic = Pick<z.infer<typeof organicSchema>, 'rank_group' | 'url'> & {
  host: string | null;
};

const taskSchema = z.looseObject({
  id: z.string().catch(''),
  result: z
    .array(z.looseObject({ items: z.array(z.unknown()).nullish().catch(null) }))
    .nullish()
    .catch(null),
});

export const hostDomain = (value: string) => domain(value.trim().toLowerCase());

function organicItems(items: readonly unknown[]): Organic[] {
  return items.flatMap((item) => {
    const parsed = organicSchema.safeParse(item);
    if (!parsed.success || parsed.data.rank_group > rt.serp_depth) return [];
    const { rank_group, url } = parsed.data;
    if (!isGoogleRedirect(url)) return [{ rank_group, url, host: hostDomain(url) }];
    const site = redirectSite(parsed.data);
    return [{ rank_group, url: site || url, host: hostDomain(site) || null }];
  });
}

function redirectSite({ domain: named, breadcrumb }: z.infer<typeof organicSchema>): string {
  if (redirectDomain(named)) return `https://${normalizeDomain(named)}`;
  const origin = /^https?:\/\/[^\s/›>]+/iu.exec(breadcrumb.trim())?.[0] ?? '';
  return redirectDomain(origin) && origin;
}

function best(organic: readonly Organic[], domains: ReadonlySet<string>) {
  let found: Organic | null = null;
  for (const item of organic)
    if (
      item.host !== null &&
      domains.has(item.host) &&
      (!found || item.rank_group < found.rank_group)
    )
      found = item;
  return { position: found?.rank_group ?? null, url: found?.url ?? null };
}

const hidden = (link: { url: string; domain: string }) =>
  !link.domain && isGoogleRedirect(link.url);

function aioOf(
  overview: Exclude<ReturnType<typeof parseOverview>, 'still_pending'>,
  owned: ReadonlySet<string>,
): RankAio {
  if (!overview.aio_present) return { kind: 'absent' };
  const sources = [...overview.references, ...overview.links];
  const cited = sources.find((link) => owned.has(hostDomain(link.domain)));
  if (cited) return { kind: 'cited', url: cited.url };
  return { kind: sources.some(hidden) ? 'unresolved' : 'not_cited' };
}

export function readRankSerp(raw: unknown, roster: RankRoster): RankReading {
  const task = taskSchema.safeParse(raw);
  if (!task.success) return { kind: 'unreadable' };
  const overview = parseOverview(
    serpEngine(rt.engine),
    { status_code: policy.dataforseo.constants.status_ok, tasks: [raw] },
    task.data.id,
  );
  if (
    overview === 'still_pending' ||
    overview.aio_present === null ||
    overview.outcome === surface.outcome_parser_error
  )
    return { kind: 'unreadable' };
  const organic = organicItems(task.data.result?.[0]?.items ?? []);
  const yours = best(organic, roster.owned);
  const unnamed = organic.some((item) => item.host === null);
  if (yours.position === null && unnamed) return { kind: 'unreadable' };
  return {
    kind: 'read',
    ...yours,
    aio: aioOf(overview, roster.owned),
    competitors: roster.competitors.flatMap((competitor) => {
      const found = best(organic, competitor.domains);
      if (found.position === null && unnamed) return [];
      return [{ competitor_id: competitor.id, name: competitor.name, ...found }];
    }),
  };
}
