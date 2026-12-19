import { chartFill, chartPath, chartStroke, useChartWidth } from '@/components/ui/chart';
import { CHART_MARKER, SERIES_WEIGHT } from '@/components/ui/chart-geometry';
import { Text } from '@/components/ui/typography';

const HEIGHT = 64;
const INSET = 4;

type LinePoint = Readonly<{ value: number | null; timestamp?: number; breakBefore?: boolean }>;

function lineRange(points: readonly LinePoint[]) {
  const values = points.flatMap((point) => (point.value === null ? [] : [point.value]));
  return values.length ? { low: Math.min(...values), high: Math.max(...values) } : null;
}

export function linePoints(points: readonly LinePoint[], width: number) {
  const range = lineRange(points);
  const first = points[0]?.timestamp ?? 0;
  const span = (points.at(-1)?.timestamp ?? first) - first;
  const x = (timestamp: number) =>
    span ? INSET + ((width - INSET * 2) * (timestamp - first)) / span : width / 2;
  const spread = range ? range.high - range.low : 0;
  const y = (value: number) =>
    spread && range ? INSET + ((HEIGHT - INSET * 2) * (range.high - value)) / spread : HEIGHT / 2;
  return points.flatMap((point) => {
    const at =
      point.value === null ? null : ([x(point.timestamp ?? first), y(point.value)] as const);
    return point.breakBefore ? [null, at] : [at];
  });
}

export function TrendLine({
  points,
  label,
  you,
  format,
  from,
  to,
}: Readonly<{
  points: readonly LinePoint[];
  label: string;
  you: boolean;
  format: (value: number) => string;
  from: string;
  to: string;
}>) {
  const [ref, width] = useChartWidth<HTMLDivElement>(320);
  const plotted = linePoints(points, width);
  const range = lineRange(points);
  const tone = you ? 1 : 2;
  const alone = plotted.filter((at, index) => at && !plotted[index - 1] && !plotted[index + 1]);
  const last = plotted.filter(Boolean).at(-1);
  const dots = last && !alone.includes(last) ? [...alone, last] : alone;
  const flat = !range || range.low === range.high;
  return (
    <div className="gap-item grid grid-cols-[auto_minmax(0,1fr)]">
      <div aria-hidden className={rangeColumn(flat)}>
        {range && (
          <Text variant="caption" numeric align="end">
            {format(range.high)}
          </Text>
        )}
        {range && !flat && (
          <Text variant="caption" numeric align="end">
            {format(range.low)}
          </Text>
        )}
      </div>
      <div ref={ref} className="gap-tight grid min-w-0">
        <svg
          role="img"
          aria-label={label}
          width={width}
          height={HEIGHT}
          viewBox={`0 0 ${width} ${HEIGHT}`}
          className="block"
        >
          <path
            d={chartPath(plotted)}
            fill="none"
            strokeWidth={SERIES_WEIGHT[you ? 'you' : 'series']}
            strokeLinecap="round"
            strokeLinejoin="round"
            className={chartStroke(tone)}
          />
          {dots.map((at) =>
            at ? (
              <circle
                key={`${at[0]}:${at[1]}`}
                cx={at[0]}
                cy={at[1]}
                r={CHART_MARKER.point}
                className={chartFill(tone)}
              />
            ) : null,
          )}
        </svg>
        <div aria-hidden className="gap-item flex justify-between">
          <Text variant="caption">{from}</Text>
          <Text variant="caption">{to}</Text>
        </div>
      </div>
    </div>
  );
}

const rangeColumn = (flat: boolean) =>
  flat ? 'flex h-16 flex-col justify-center' : 'flex h-16 flex-col justify-between';
