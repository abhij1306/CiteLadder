import { sql, type RawBuilder } from 'kysely';
import type { Database } from '../db/database.ts';
import { pageOrder, signalColumn, type pageSorts } from './page-order.ts';
import {
  pageRows,
  pageSources,
  pathFilter,
  revenueSum,
  withPaths,
  type PageRead,
  type PageSources,
} from './page-sources.ts';

type Rows = RawBuilder<unknown>;
type Measure = Exclude<(typeof pageSorts)[keyof typeof pageSorts], 'canonical_url'>;
const NO_VALUE = -1;

function measured(sources: PageSources, measure: Measure): Rows {
  const total = (rows: Rows, value: Rows) =>
    sql`select url_hash,${value} as value from ${rows} group by url_hash`;
  switch (measure) {
    case 'requests':
      return total(sources.bot, sql`sum(requests)::integer`);
    case 'sessions':
      return total(sources.landing, sql`sum(sessions)::integer`);
    case 'key_events':
      return total(sources.landing, sql`sum(key_events)`);
    case 'purchase_revenue':
      return total(sources.landing, revenueSum);
    case 'citations':
      return total(sources.citations, sql`count(*)::integer`);
    case 'clicks':
      return total(sources.search, sql`sum(clicks)::integer`);
    case 'impressions':
      return total(sources.search, sql`sum(impressions)::integer`);
    case 'organic_sessions':
      return total(sources.organic, sql`sum(sessions)::integer`);
    case 'findings':
      return sql`select url_hash,findings as value from (${sources.findings}) n`;
    default: {
      const unhandled: never = measure;
      return unhandled;
    }
  }
}

function placedPages(sources: PageSources): Rows {
  const { bot, landing, citations, inventory, search, organic } = sources;
  const page = (source: string, rows: Rows, stored = sql`null::text,null::text`) =>
    sql`select ${sql.lit(source)} as source,url_hash,canonical_url,${stored} from ${rows}`;
  const stored = sql`folder,resource_class`;
  const from = (column: string, source: string) =>
    sql`min(${sql.ref(column)}) filter(where source=${sql.lit(source)})`;
  const first = (column: string, order: string[]) =>
    sql`coalesce(${sql.join(order.map((source) => from(column, source)))})`;
  return sql`select url_hash,null::text as stored_display_path,
      ${first('canonical_url', ['landing', 'inventory', 'citation', 'bot', 'search', 'organic'])} as canonical_url,
      ${first('folder', ['bot', 'landing'])} as stored_folder,
      ${first('resource_class', ['bot', 'landing'])} as stored_resource_class
    from (${page('bot', bot, stored)} union all ${page('landing', landing, stored)}
      union all ${page('citation', citations)}
      union all select 'inventory',u.url_hash,u.normalized_url,null,null from ${inventory}
      union all ${page('search', search)} union all ${page('organic', organic)})
      as page(source,url_hash,canonical_url,folder,resource_class) group by url_hash`;
}

type RankedPage = { url_hash: string; value: number | string };

async function leadingByMeasure(input: {
  sources: PageSources;
  measure: Measure;
  order: ReturnType<typeof pageOrder>;
  limit: number;
  ranked: (pages: Rows) => Promise<RankedPage[]>;
}): Promise<RankedPage[]> {
  const { sources, measure, order, limit, ranked } = input;
  const { rank, after } = order;
  const value = sql.ref('value');
  if (measure === 'clicks') {
    const clicked = await ranked(measured({ ...sources, search: sources.clicked }, measure));
    if (clicked.length === limit) return clicked;
  }
  const measures = sql`select url_hash,${rank(value)} as value from (${measured(sources, measure)}) m`;
  const leading = await ranked(measures);
  if (Number(leading[limit - 1]?.value ?? NO_VALUE) > NO_VALUE) return leading;
  const { bot, landing, citations, inventory, search, organic } = sources;
  const noValue = sql`${sql.lit(NO_VALUE)}::float8`;
  const unmeasured = [bot, landing, citations, inventory, search, organic].map(
    (rows) => sql`(select distinct url_hash,${noValue} as value
      from (select url_hash from ${rows}) r
      where not exists (select 1 from measures m where m.url_hash=r.url_hash)
        and ${after(noValue)}
      order by url_hash desc limit ${limit})`,
  );
  const others = sql.join(unmeasured, sql` union `);
  const all = sql`select url_hash,value::float8 as value from measures union ${others}`;
  return ranked(sql`with measures as materialized (${measures}) ${all}`);
}

export async function leadingPages(db: Database, read: PageRead): Promise<string[] | null> {
  const { options } = read;
  if (options.url_hash || options.url_hashes || options.dataset_limit) return null;
  const sources = pageSources(db, read),
    order = pageOrder(options),
    { column, rank, after, by } = order,
    signal = signalColumn(options.signal),
    paths = pathFilter(options),
    limit = pageRows(options),
    value = sql.ref('value');
  const first = (pages: Rows) => sql`select url_hash,value from (${pages}) p
    where ${after(value)} ${by(value)} limit ${limit}`;
  const ranked = async (pages: Rows) => (await sql<RankedPage>`${first(pages)}`.execute(db)).rows;
  const hashes = (rows: RankedPage[]) => rows.map((row) => row.url_hash);
  const signalled =
    signal && sql`select url_hash from (${measured(sources, signal)}) s where value>0`;
  const valued = (pages: Rows) =>
    column === 'canonical_url'
      ? sql`select p.*,p.canonical_url as value from (${pages}) p`
      : sql`select p.*,${rank(sql.ref('m.value'))} as value from (${pages}) p
          left join (${measured(sources, column)}) m using(url_hash)`;
  if (paths || column === 'canonical_url') {
    const onlySignalled = signalled ? sql`and url_hash in (${signalled})` : sql``;
    const placed = valued(sql`select * from (${placedPages(sources)}) k
      where canonical_url is not null ${onlySignalled}`);
    if (!paths) return hashes(await ranked(placed));
    const ordered = sql`select * from (${placed}) o where ${after(value)} ${by(value)}`;
    return hashes(await ranked(sql`select * from (${withPaths(ordered)}) f where ${paths}`));
  }
  if (signalled) return hashes(await ranked(valued(signalled)));
  return hashes(await leadingByMeasure({ sources, measure: column, order, limit, ranked }));
}
