export const TREND_LINE_HEIGHT = 64;
const INSET = 4;

export type LinePoint = Readonly<{
  value: number | null;
  timestamp?: number;
  breakBefore?: boolean;
}>;

export function lineRange(points: readonly LinePoint[]) {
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
    spread && range
      ? INSET + ((TREND_LINE_HEIGHT - INSET * 2) * (range.high - value)) / spread
      : TREND_LINE_HEIGHT / 2;
  return points.flatMap((point) => {
    const at =
      point.value === null ? null : ([x(point.timestamp ?? first), y(point.value)] as const);
    return point.breakBefore ? [null, at] : [at];
  });
}

type Plotted = ReturnType<typeof linePoints>;

export function lineDots(plotted: Plotted) {
  const alone = plotted.filter((at, index) => at && !plotted[index - 1] && !plotted[index + 1]);
  const last = plotted.filter(Boolean).at(-1);
  return last && !alone.includes(last) ? [...alone, last] : alone;
}
