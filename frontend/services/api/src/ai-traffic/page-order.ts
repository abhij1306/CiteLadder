import { sql, type RawBuilder } from 'kysely';
import { pageSignalSchema, type PageSignal } from '@citeladder/contracts/ai-traffic';
import { ApiError } from '../errors.ts';

export const pageSorts = {
  requests_desc: 'requests',
  sessions_desc: 'sessions',
  key_events_desc: 'key_events',
  purchase_revenue_desc: 'purchase_revenue',
  citations_desc: 'citations',
  clicks_desc: 'clicks',
  impressions_desc: 'impressions',
  organic_sessions_desc: 'organic_sessions',
  findings_desc: 'findings',
  url_asc: 'canonical_url',
} as const;
const signalColumns = {
  search_clicks: 'clicks',
  organic_sessions: 'organic_sessions',
  referrals: 'sessions',
  citations: 'citations',
  findings: 'findings',
  crawl: 'requests',
} as const satisfies Readonly<Record<PageSignal, string>>;
export function signalColumn(signal: string | null | undefined) {
  if (signal === null || signal === undefined) return null;
  const parsed = pageSignalSchema.safeParse(signal);
  if (!parsed.success) throw new ApiError(422, 'Invalid Pages signal');
  return signalColumns[parsed.data];
}

function pageCursor(sortValue: RawBuilder<unknown>, ascending: boolean, after: string[]) {
  if (!after.length) return sql`true`;
  const [sortAfter, hashAfter] = after;
  if (
    after.length !== 2 ||
    hashAfter === undefined ||
    !/^[a-f0-9]{64}$/u.test(hashAfter) ||
    (!ascending && !Number.isFinite(Number(sortAfter)))
  )
    throw new ApiError(422, 'Invalid Pages cursor');
  if (ascending) return sql`(${sortValue},url_hash)>(${sortAfter},${hashAfter})`;
  return sql`(${sortValue},url_hash)<(${Number(sortAfter)},${hashAfter})`;
}
export function pageSortKey(sort?: string | null): keyof typeof pageSorts {
  if (sort === null || sort === undefined) return 'requests_desc';
  if (!isPageSort(sort)) throw new ApiError(422, 'Invalid Pages sort');
  return sort;
}
function isPageSort(sort: string): sort is keyof typeof pageSorts {
  return Object.hasOwn(pageSorts, sort);
}

export function pageOrder(options: { sort?: string | null; after?: string[] }) {
  const column = pageSorts[pageSortKey(options.sort)];
  const ascending = column === 'canonical_url',
    direction = sql.raw(ascending ? 'asc' : 'desc');
  return {
    column,
    rank: (value: RawBuilder<unknown>) => (ascending ? value : sql`coalesce(${value},-1)`),
    after: (rank: RawBuilder<unknown>) => pageCursor(rank, ascending, options.after ?? []),
    by: (rank: RawBuilder<unknown>) => sql`order by ${rank} ${direction},url_hash ${direction}`,
  };
}
