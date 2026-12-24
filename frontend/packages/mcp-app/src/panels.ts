import type { AnalyticsSelection } from '@citeladder/contracts/mcp-app';
import { isAbsent, readableUrl, urlCellText, urlCut, type Formatted } from '@/lib/format';
import { appPolicy } from './config';
import { absence, panel, figures, note, scopeLabel, unavailable, type PanelLink } from './panel';
import { el } from './dom';
import { readOverview, readSite, readSources } from './evidence';
import { day, rate } from './format';
import { attempt } from './read';

type PanelInput = Readonly<{ evidence: unknown; selection: AnalyticsSelection; link: PanelLink }>;
type Cell = Node | string | number;
type Row = Readonly<{ name: Cell; value: Cell; highlight?: boolean }>;

const HEAD =
  'text-table-head font-sans text-ink-2 whitespace-nowrap bg-well sticky top-0 z-raised h-table-head px-cell-x align-middle';
const ROW = 'h-row transition-colors duration-fast';

const printed = (value: Formatted): Cell => (isAbsent(value) ? absence(value.absent) : value);

const cut =
  typeof ResizeObserver === 'undefined'
    ? null
    : new ResizeObserver((entries) => {
        for (const { target } of entries)
          if (target.scrollWidth > target.clientWidth)
            target.setAttribute('title', target.textContent ?? '');
          else target.removeAttribute('title');
      });

function clamped(value: string) {
  const cell = el('span', { class: 'block min-w-0 truncate' }, value);
  cut?.observe(cell);
  return cell;
}

function rows(head: readonly [string, string], body: readonly Row[]) {
  return el(
    'div',
    { class: 'table-frame bg-panel relative w-full max-w-full min-w-0 overflow-hidden' },
    el(
      'table',
      {
        class: 'text-body font-sans text-ink-2 w-full border-separate border-spacing-0 table-fixed',
      },
      el(
        'thead',
        {},
        el(
          'tr',
          { class: ROW },
          el('th', { scope: 'col', class: `${HEAD} text-left` }, head[0]),
          el('th', { scope: 'col', class: `${HEAD} tabular-nums text-right` }, head[1]),
        ),
      ),
      el(
        'tbody',
        {},
        ...body.map((row) =>
          el(
            'tr',
            { class: ROW, 'data-you': row.highlight ? 'true' : undefined },
            el(
              'td',
              { class: 'text-body font-sans px-cell-x py-cell-y text-left align-middle' },
              typeof row.name === 'string' ? clamped(row.name) : row.name,
            ),
            el(
              'td',
              {
                class:
                  'text-label font-sans text-ink px-cell-x py-cell-y align-middle whitespace-nowrap text-right tabular-nums',
              },
              row.value,
            ),
          ),
        ),
      ),
    ),
  );
}

function you(name: string) {
  return el(
    'div',
    { class: 'flex min-w-0 items-center gap-item' },
    clamped(name),
    el(
      'span',
      {
        title: 'You',
        'data-tag-kind': 'category',
        class:
          'text-caption-strong font-sans border border-transparent bg-state-selected inline-flex min-h-tag max-w-full min-w-0 shrink-0 items-center gap-0.5 rounded-full px-2 normal-nums whitespace-nowrap text-ink font-emphasis',
      },
      el('span', { class: 'min-w-0 truncate' }, 'You'),
    ),
  );
}

function urlText(url: string) {
  const shown = urlCellText(url, null);
  const { head, tail } = urlCut(shown);
  return el(
    'span',
    {
      'data-url-text': '',
      class: 'rounded-mark flex min-w-0 whitespace-nowrap',
      title: readableUrl(url),
    },
    head ? el('span', { class: 'min-w-4 truncate' }, head) : null,
    el(
      'span',
      { class: head ? 'url-tail min-w-0 shrink-0 truncate' : 'max-w-full min-w-0 truncate' },
      tail,
    ),
  );
}

const byMentions = (a: { mention_rate: number | null }, b: { mention_rate: number | null }) =>
  (b.mention_rate ?? -1) - (a.mention_rate ?? -1);

export function overviewPanel({ evidence, selection, link }: PanelInput) {
  const projection = attempt(readOverview, evidence);
  const scope = scopeLabel(selection);
  if (!projection)
    return panel(
      { title: 'AI visibility', meta: scope, link },
      unavailable(evidence, 'Visibility'),
    );
  const ranked = [...projection.rankings].sort(byMentions);
  const top = ranked.slice(0, appPolicy.rows.brands);
  const asked = ranked.find((row) => row.name === selection.competitor);
  if (asked && !top.includes(asked)) top.push(asked);
  return panel(
    {
      title: 'AI visibility',
      meta: [`Audit of ${day(projection.created_at)}`, scope].filter(Boolean).join(' · '),
      link,
    },
    figures([
      { label: 'Brand mention rate', value: printed(rate(projection.visibility_rate)) },
      { label: 'Owned citation rate', value: printed(rate(projection.owned_citation_rate)) },
    ]),
    top.length
      ? rows(
          ['Brand', 'Mention rate'],
          top.map((row) => ({
            name: row.is_brand ? you(row.name) : row.name,
            value: printed(rate(row.mention_rate)),
            highlight: row.name === selection.competitor,
          })),
        )
      : note('No brands were named in this audit.'),
  );
}

function sourcesTitle(selection: AnalyticsSelection) {
  if (selection.level !== 'url') return 'Cited domains';
  return selection.domain ? `Cited pages on ${selection.domain}` : 'Cited pages';
}

export function sourcesPanel({ evidence, selection, link }: PanelInput) {
  const pages = selection.level === 'url';
  const frame = { title: sourcesTitle(selection), meta: scopeLabel(selection), link };
  const sources = attempt(readSources, evidence);
  if (!sources) return panel(frame, unavailable(evidence, 'Source'));
  const items = sources.items.slice(0, appPolicy.rows.sources);
  return panel(
    frame,
    items.length
      ? rows(
          [pages ? 'Page' : 'Domain', 'Citations'],
          items.map((row) => ({
            name: pages ? urlText(row.key) : row.key,
            value: row.annotations,
          })),
        )
      : note('No citations observed in this audit.'),
  );
}

const score = (value: number | null) =>
  value === null ? absence('unavailable') : Math.round(value);

export function siteHealthPanel({ evidence, link }: Omit<PanelInput, 'selection'>) {
  const site = attempt(readSite, evidence);
  if (!site) return panel({ title: 'Site Health', link }, unavailable(evidence, 'Site Health'));
  const issues = site.top_issues?.slice(0, appPolicy.rows.issues);
  return panel(
    { title: 'Site Health', meta: `Crawl of ${day(site.observed_at)}`, link },
    figures([
      { label: 'Web fundamentals', value: score(site.scores.web_fundamentals) },
      { label: 'AEO readiness', value: score(site.scores.aeo_readiness) },
    ]),
    !issues && note('Issues are unavailable for this crawl.'),
    issues?.length === 0 && note('No issues found in this crawl.'),
    issues?.length
      ? rows(
          ['Top issue', 'Pages'],
          issues.map((issue) => ({ name: issue.title, value: issue.affected_pages })),
        )
      : null,
  );
}
