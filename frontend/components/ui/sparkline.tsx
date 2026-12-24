import { chartFill, chartStroke, type ChartTone } from '@/components/ui/chart';
import { CHART_MARKER, chartPath, SERIES_WEIGHT } from '@/components/ui/chart-geometry';

const WIDTH = 80;
const HEIGHT = 24;
const PAD = 3;

const TONE: ChartTone = 2;

function sparkPoints(values: readonly (number | null)[]) {
  const measured = values.filter((value): value is number => value !== null);
  const low = measured.length ? Math.min(...measured) : 0;
  const span = (measured.length ? Math.max(...measured) : 1) - low || 1;
  const step = values.length > 1 ? (WIDTH - PAD * 2) / (values.length - 1) : 0;
  return values.map((value, index) =>
    value === null
      ? null
      : ([PAD + index * step, PAD + (HEIGHT - PAD * 2) * (1 - (value - low) / span)] as const),
  );
}

export function Sparkline({
  values,
  label,
}: Readonly<{
  values: readonly (number | null)[];
  label?: string;
}>) {
  const points = sparkPoints(values);
  const last = points.at(-1);
  return (
    <svg // NOSONAR
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
      width={WIDTH}
      height={HEIGHT}
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      className="inline-block shrink-0 overflow-visible align-middle"
    >
      <path
        d={chartPath(points)}
        fill="none"
        strokeWidth={SERIES_WEIGHT.series}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={chartStroke(TONE)}
      />
      {last ? (
        <circle cx={last[0]} cy={last[1]} r={CHART_MARKER.spark} className={chartFill(TONE)} />
      ) : null}
    </svg>
  );
}
