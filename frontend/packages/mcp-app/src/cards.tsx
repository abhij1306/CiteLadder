import type { ReactNode } from 'react';
import {
  mcpSiteSnapshotSchema,
  mcpVisibilitySourcesSchema,
  type AnalyticsSelection,
} from '@citeladder/contracts/mcp-app';
import { visibilitySchema } from '@citeladder/contracts/visibility';
import { Absence, printed } from '@/components/ui/absence';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  UrlText,
  YouTag,
} from '@/components/ui/table';
import { Inline } from '@/components/ui/layout';
import { appPolicy } from './config';
import { Card, Figures, Note, scopeLabel, Unavailable, type CardLink } from './card';
import { day, rate } from './format';

type CardProps = Readonly<{ evidence: unknown; selection: AnalyticsSelection; link: CardLink }>;
type Row = Readonly<{ key: string; name: ReactNode; value: ReactNode; highlight?: boolean }>;

function Rows({ head, rows }: Readonly<{ head: readonly [string, string]; rows: readonly Row[] }>) {
  return (
    <Table fixed>
      <TableHeader>
        <TableRow>
          <TableHead>{head[0]}</TableHead>
          <TableHead numeric>{head[1]}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.key} highlight={row.highlight}>
            <TableCell>{row.name}</TableCell>
            <TableCell numeric>{row.value}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

const byMentions = (a: { mention_rate: number | null }, b: { mention_rate: number | null }) =>
  (b.mention_rate ?? -1) - (a.mention_rate ?? -1);

export function OverviewCard({ evidence, selection, link }: CardProps) {
  const parsed = visibilitySchema.safeParse(evidence);
  const scope = scopeLabel(selection);
  if (!parsed.success)
    return (
      <Card title="AI visibility" meta={scope} link={link}>
        <Unavailable evidence={evidence} subject="Visibility" />
      </Card>
    );
  const projection = parsed.data;
  const ranked = [...projection.rankings].sort(byMentions);
  const top = ranked.slice(0, appPolicy.rows.brands);
  const asked = ranked.find((row) => row.name === selection.competitor);
  if (asked && !top.includes(asked)) top.push(asked);
  return (
    <Card
      title="AI visibility"
      meta={[`Audit of ${day(projection.created_at)}`, scope].filter(Boolean).join(' · ')}
      link={link}
    >
      <Figures
        items={[
          { label: 'Brand mention rate', value: printed(rate(projection.visibility_rate)) },
          { label: 'Owned citation rate', value: printed(rate(projection.owned_citation_rate)) },
        ]}
      />
      {top.length ? (
        <Rows
          head={['Brand', 'Mention rate']}
          rows={top.map((row) => ({
            key: row.name,
            name: row.is_brand ? (
              <Inline gap="item">
                {row.name}
                <YouTag />
              </Inline>
            ) : (
              row.name
            ),
            value: printed(rate(row.mention_rate)),
            highlight: row.name === selection.competitor,
          }))}
        />
      ) : (
        <Note>No brands were named in this audit.</Note>
      )}
    </Card>
  );
}

function sourcesTitle(selection: AnalyticsSelection) {
  if (selection.level !== 'url') return 'Cited domains';
  return selection.domain ? `Cited pages on ${selection.domain}` : 'Cited pages';
}

export function SourcesCard({ evidence, selection, link }: CardProps) {
  const pages = selection.level === 'url';
  const title = sourcesTitle(selection);
  const meta = scopeLabel(selection);
  const parsed = mcpVisibilitySourcesSchema.safeParse(evidence);
  if (!parsed.success)
    return (
      <Card title={title} meta={meta} link={link}>
        <Unavailable evidence={evidence} subject="Source" />
      </Card>
    );
  const items = parsed.data.items.slice(0, appPolicy.rows.sources);
  return (
    <Card title={title} meta={meta} link={link}>
      {items.length ? (
        <Rows
          head={[pages ? 'Page' : 'Domain', 'Citations']}
          rows={items.map((row) => ({
            key: row.key,
            name: pages ? <UrlText url={row.key} /> : row.key,
            value: row.annotations,
          }))}
        />
      ) : (
        <Note>No citations observed in this audit.</Note>
      )}
    </Card>
  );
}

const score = (value: number | null) =>
  value === null ? <Absence state="unavailable" /> : Math.round(value);

export function SiteHealthCard({ evidence, link }: Omit<CardProps, 'selection'>) {
  const parsed = mcpSiteSnapshotSchema.safeParse(evidence);
  if (!parsed.success)
    return (
      <Card title="Site Health" link={link}>
        <Unavailable evidence={evidence} subject="Site Health" />
      </Card>
    );
  const site = parsed.data;
  const issues = site.top_issues?.slice(0, appPolicy.rows.issues);
  return (
    <Card title="Site Health" meta={`Crawl of ${day(site.observed_at)}`} link={link}>
      <Figures
        items={[
          { label: 'Web fundamentals', value: score(site.scores.web_fundamentals) },
          { label: 'AI readiness', value: score(site.scores.aeo_readiness) },
        ]}
      />
      {!issues && <Note>Issues are unavailable for this crawl.</Note>}
      {issues?.length === 0 && <Note>No issues found in this crawl.</Note>}
      {issues?.length ? (
        <Rows
          head={['Top issue', 'Pages']}
          rows={issues.map((issue) => ({
            key: issue.rule_id,
            name: issue.title,
            value: issue.affected_pages,
          }))}
        />
      ) : null}
    </Card>
  );
}
