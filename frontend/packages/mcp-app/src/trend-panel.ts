import type { AnalyticsSelection } from '@citeladder/contracts/mcp-app';
import { CHART_MARKER, chartPath, SERIES_WEIGHT } from '@/components/ui/chart-geometry';
import { availabilityLabel, percentText } from '@/lib/format';
import { toValuePoints } from '@/lib/visibility/trends';
import { absence, panel, figures, scopeLabel, unavailable, type PanelLink } from './panel';
import { el, svg } from './dom';
import { readTrend } from './evidence';
import { day } from './format';
import { attempt } from './read';
import { lineDots, linePoints, lineRange, TREND_LINE_HEIGHT, type LinePoint } from './trend-line';

const FALLBACK_WIDTH = 320;
const CAPTION = 'text-caption font-sans text-ink-2';
const TONE = {
  you: { stroke: 'stroke-data-you', fill: 'fill-data-you bg-data-you', weight: SERIES_WEIGHT.you },
  rival: {
    stroke: 'stroke-data-rival-1',
    fill: 'fill-data-rival-1 bg-data-rival-1',
    weight: SERIES_WEIGHT.series,
  },
} as const;

const shown = (value: number | null | undefined) =>
  value == null ? absence('not_measured') : percentText(value / 100);
const spoken = (value: number | null) =>
  value === null ? availabilityLabel('not_measured') : percentText(value / 100);
const percent = (value: number | null | undefined) => (value == null ? null : value * 100);

type Line = Readonly<{
  points: readonly LinePoint[];
  label: string;
  tone: keyof typeof TONE;
  from: string;
  to: string;
}>;

function plot({ points, label, tone }: Line, width: number) {
  const plotted = linePoints(points, width);
  const { stroke, fill, weight } = TONE[tone];
  return svg(
    'svg',
    {
      role: 'img',
      'aria-label': label,
      width: String(width),
      height: String(TREND_LINE_HEIGHT),
      viewBox: `0 0 ${width} ${TREND_LINE_HEIGHT}`,
      class: 'block',
    },
    svg('path', {
      d: chartPath(plotted),
      fill: 'none',
      'stroke-width': String(weight),
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      class: stroke,
    }),
    ...lineDots(plotted).map((at) =>
      at
        ? svg('circle', {
            cx: String(at[0]),
            cy: String(at[1]),
            r: String(CHART_MARKER.point),
            class: fill,
          })
        : null,
    ),
  );
}

function trendLine(line: Line) {
  const range = lineRange(line.points);
  const flat = !range || range.low === range.high;
  const edge = (value: number) =>
    el('span', { class: `${CAPTION} tabular-nums text-end` }, percentText(value / 100));
  const drawing = el('div', { class: 'gap-tight grid min-w-0' });
  const footer = el(
    'div',
    { 'aria-hidden': 'true', class: 'gap-item flex justify-between' },
    el('span', { class: CAPTION }, line.from),
    el('span', { class: CAPTION }, line.to),
  );
  let drawn = 0;
  const draw = () => {
    const measured = Math.round(drawing.getBoundingClientRect().width);
    const width = measured > 0 ? measured : FALLBACK_WIDTH;
    if (width === drawn) return;
    drawn = width;
    drawing.replaceChildren(plot(line, width), footer);
  };
  draw();
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(draw).observe(drawing);
  return el(
    'div',
    { class: 'trend-plot gap-item grid' },
    el(
      'div',
      {
        'aria-hidden': 'true',
        class: flat ? 'flex h-16 flex-col justify-center' : 'flex h-16 flex-col justify-between',
      },
      range ? edge(range.high) : null,
      range && !flat ? edge(range.low) : null,
    ),
    drawing,
  );
}

export function trendsPanel({
  evidence,
  selection,
  link,
}: Readonly<{
  evidence: Record<string, unknown>;
  selection: AnalyticsSelection;
  link: PanelLink;
}>) {
  const competitor = selection.competitor ?? null;
  const title = competitor ? `${competitor} mention rate` : 'Brand mention rate';
  const meta = [`${day(selection.from_at)} to ${day(selection.to_at)}`, scopeLabel(selection)]
    .filter(Boolean)
    .join(' · ');
  const points = attempt(readTrend, evidence.points);
  if (evidence.state !== 'available' || !points?.length)
    return panel({ title, meta, link }, unavailable(evidence, 'Visibility history'));
  const line = toValuePoints({
    points,
    readValue: (point) =>
      percent(
        competitor
          ? point.rankings.find((row) => row.name === competitor)?.mention_rate
          : point.brand_mention_rate,
      ),
  });
  const last = day(points.at(-1)?.completed_at);
  const spokenPoints = points
    .map((point, index) => `${day(point.completed_at)} ${spoken(line[index]?.value ?? null)}`)
    .join(', ');
  return panel(
    { title, meta, link },
    figures([
      { label: `Latest run, ${last}`, value: shown(line.at(-1)?.value) },
      { label: 'Runs in this window', value: points.length },
    ]),
    trendLine({
      points: line,
      label: `${title}: ${spokenPoints}`,
      tone: competitor ? 'rival' : 'you',
      from: day(points[0]?.completed_at),
      to: last,
    }),
  );
}
