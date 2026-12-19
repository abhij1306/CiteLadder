import type { AnalyticsSelection } from '@citeladder/contracts/mcp-app';
import { visibilityTrendListSchema } from '@citeladder/contracts/visibility-trends';
import { Absence } from '@/components/ui/absence';
import { TrendLine } from '@/components/ui/trend-line';
import { availabilityLabel, percentText } from '@/lib/format';
import { toChartPoints, toNamedChartPoints } from '@/lib/visibility/trends';
import { Card, Figures, scopeLabel, Unavailable, type CardLink } from './card';
import { day } from './format';

const shown = (value: number | null | undefined) =>
  value == null ? <Absence state="not_measured" /> : percentText(value / 100);
const spoken = (value: number | null) =>
  value === null ? availabilityLabel('not_measured') : percentText(value / 100);

export function TrendsCard({
  evidence,
  selection,
  link,
}: Readonly<{ evidence: Record<string, unknown>; selection: AnalyticsSelection; link: CardLink }>) {
  const competitor = selection.competitor ?? null;
  const title = competitor ? `${competitor} mention rate` : 'Brand mention rate';
  const meta = [`${day(selection.from_at)} to ${day(selection.to_at)}`, scopeLabel(selection)]
    .filter(Boolean)
    .join(' · ');
  const parsed = visibilityTrendListSchema.safeParse(evidence.points);
  if (evidence.state !== 'available' || !parsed.success || !parsed.data.length)
    return (
      <Card title={title} meta={meta} link={link}>
        <Unavailable evidence={evidence} subject="Visibility history" />
      </Card>
    );
  const points = parsed.data;
  const metric = 'brand_mention_rate';
  const line = competitor
    ? toNamedChartPoints({ points, metric, name: competitor })
    : toChartPoints({ points, metric });
  const latest = line.at(-1);
  const first = day(points[0]?.completed_at);
  const last = day(points.at(-1)?.completed_at);
  const spokenPoints = points
    .map((point, index) => `${day(point.completed_at)} ${spoken(line[index]?.value ?? null)}`)
    .join(', ');
  return (
    <Card title={title} meta={meta} link={link}>
      <Figures
        items={[
          {
            label: `Latest run, ${last}`,
            value: shown(latest?.value),
          },
          { label: 'Runs in this window', value: points.length },
        ]}
      />
      <TrendLine
        points={line}
        you={!competitor}
        label={`${title}: ${spokenPoints}`}
        format={(value) => percentText(value / 100)}
        from={first}
        to={last}
      />
    </Card>
  );
}
