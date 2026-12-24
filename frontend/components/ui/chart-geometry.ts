export const SERIES_WEIGHT = {
  you: 2,
  series: 1.5,
  'trend-you': 2.75,
  'trend-series': 1.75,
  faint: 1.25,
} as const;

export const CHART_MARKER = {
  point: 2.5,
  spark: 2.25,
  marker: 3,
  version: 3,
  event: 3,
  active: 4,
  key: 4,
} as const;

export const CHART_OUTLINE = 2;

export const CHART_TEXT_SIZE = 12;

export const CHART_RULE_DASH = {
  grid: '3 3',
  'plot-cursor': '3 3',
  cursor: '4 4',
  bridge: '4 4',
  comparison: '4 4',
  connector: '3 4',
  version: '4 3',
  event: '2 3',
} as const;

export const CHART_PLOT_TOP = { bare: 8, captioned: 28 } as const;

export const CHART_AXIS = {
  tickGap: 4,
  labelDrop: 12,
  captionRise: 14,
  charWidth: 7,
  padding: 14,
  tickSpacing: 110,
} as const;

export const CHART_KEY_GLYPH = { width: 16, height: 10 } as const;

export function chartPath(points: readonly (readonly [number, number] | null)[]): string {
  let path = '';
  let pen = false;
  for (const point of points) {
    if (!point) {
      pen = false;
      continue;
    }
    path += `${pen ? 'L' : 'M'}${point[0].toFixed(1)} ${point[1].toFixed(1)}`;
    pen = true;
  }
  return path;
}
