import { chartFill, chartStroke, SERIES_FILL_OPACITY, type ChartTone } from '@/components/ui/chart';
import { CHART_MARKER, SERIES_WEIGHT } from '@/components/ui/chart-geometry';
import { MEDIA } from '@/lib/breakpoints';
import { useMediaQuery } from '@/lib/use-media-query';
import { cn } from '@/lib/utils';

const LABEL_RADIUS = 1.1;
const GLYPH_EMS = 0.56;

const WIDE = { width: 400, height: 300, radius: 105, labelSize: 8, baseline: 2.5 } as const;
const PHONE = { width: 320, height: 270, radius: 80, labelSize: 12, baseline: 4 } as const;

type RadarFrame = typeof WIDE | typeof PHONE;
const RINGS = [25, 50, 75, 100];

type RadarAxis = Readonly<{ key: string; label: string }>;
type RadarShape = Readonly<{
  key: string;
  values: readonly number[];
  tone: ChartTone;
  lead: boolean;
}>;

function point(
  { width, height, radius }: RadarFrame,
  { index, count, value }: Readonly<{ index: number; count: number; value: number }>,
) {
  const angle = -Math.PI / 2 + (index * 2 * Math.PI) / count;
  const reach = (radius * value) / 100;
  return [width / 2 + Math.cos(angle) * reach, height / 2 + Math.sin(angle) * reach] as const;
}

function anchorOf(offset: number) {
  if (Math.abs(offset) < 1) return 'middle';
  return offset > 0 ? 'start' : 'end';
}

const polygon = (frame: RadarFrame, values: readonly number[]) =>
  values
    .map((value, index) => point(frame, { index, count: values.length, value }).join(','))
    .join(' ');

function labelLines(label: string, anchor: ReturnType<typeof anchorOf>): readonly string[] {
  const words = label.split(' ');
  if (anchor === 'middle' || words.length < 2) return [label];
  const half = Math.ceil(words.length / 2);
  return [words.slice(0, half).join(' '), words.slice(half).join(' ')];
}

function fittedSize(frame: RadarFrame, x: number, lines: readonly string[]) {
  const middle = frame.width / 2;
  const offset = Math.abs(x - middle);
  const room = offset < 1 ? frame.width : middle - offset;
  const longest = Math.max(...lines.map((line) => line.length));
  return Math.min(frame.labelSize, room / (longest * GLYPH_EMS));
}

function AxisLabel({
  frame,
  label,
  at: [x, y],
}: Readonly<{ frame: RadarFrame; label: string; at: readonly [number, number] }>) {
  const anchor = anchorOf(x - frame.width / 2);
  const lines = frame === PHONE ? labelLines(label, anchor) : [label];
  const size = frame === PHONE ? fittedSize(frame, x, lines) : frame.labelSize;
  const top = y + frame.baseline - ((lines.length - 1) * size) / 2;
  return (
    <text y={top} textAnchor={anchor} fontSize={size} className="fill-ink-2">
      {lines.map((line, index) => (
        <tspan key={line} x={x} dy={index === 0 ? 0 : size}>
          {line}
        </tspan>
      ))}
    </text>
  );
}

export function RadarChart({
  axes,
  shapes,
}: Readonly<{ axes: readonly RadarAxis[]; shapes: readonly RadarShape[] }>) {
  const frame = useMediaQuery(MEDIA.phone) ? PHONE : WIDE;
  const count = axes.length;
  return (
    <svg
      aria-hidden
      focusable="false"
      viewBox={`0 0 ${frame.width} ${frame.height}`}
      className="block h-auto w-full"
    >
      {RINGS.map((ring) => (
        <polygon
          key={ring}
          points={polygon(
            frame,
            axes.map(() => ring),
          )}
          className="stroke-rule fill-none"
        />
      ))}
      {axes.map((axis, index) => {
        const [x, y] = point(frame, { index, count, value: 100 });
        return (
          <g key={axis.key}>
            <line
              x1={frame.width / 2}
              y1={frame.height / 2}
              x2={x}
              y2={y}
              className="stroke-rule"
            />
            <AxisLabel
              frame={frame}
              label={axis.label}
              at={point(frame, { index, count, value: 100 * LABEL_RADIUS })}
            />
          </g>
        );
      })}
      {shapes.map((shape) => {
        const weight = shape.lead ? 'you' : 'faint';
        return (
          <polygon
            key={shape.key}
            points={polygon(frame, shape.values)}
            className={cn(chartStroke(shape.tone), chartFill(shape.tone))}
            fillOpacity={SERIES_FILL_OPACITY[weight]}
            strokeWidth={SERIES_WEIGHT[weight]}
          />
        );
      })}
    </svg>
  );
}

const LEGEND_DOT = CHART_MARKER.key * 2;

export function LegendDot({ tone }: Readonly<{ tone: ChartTone | undefined }>) {
  return (
    <svg
      aria-hidden
      width={LEGEND_DOT}
      height={LEGEND_DOT}
      viewBox={`0 0 ${LEGEND_DOT} ${LEGEND_DOT}`}
      className="shrink-0"
    >
      <circle
        cx={CHART_MARKER.key}
        cy={CHART_MARKER.key}
        r={CHART_MARKER.key}
        className={tone ? chartFill(tone) : 'fill-rule'}
      />
    </svg>
  );
}
