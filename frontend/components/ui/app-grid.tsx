import { createElement, type HTMLAttributes } from 'react';

import { useOnPage } from '@/components/ui/section';
import { cn } from '@/lib/utils';

/**
 * AppGrid — the app's only grids, so a page picks a layout instead of
 * setting columns or gaps. The gap is always the card gap (`workspace-gap`,
 * 12 in the app since decision D11) and cards in a
 * row stretch to one height.
 *
 * A KPI row is one row from 981px (decision D9: 4 across at the owner's 982px,
 * never 2 × 2, never 2 + 1) and one column on a phone:
 *
 *   `quarters`    — four equal (a KPI row).
 *   `fifths`      — five equal (a five-figure KPI row).
 *   `pair`        — two equal (a two-figure KPI row).
 *   `thirds`      — three equal: one row from 981px, never 2 + 1.
 *   `main-aside`  — 2fr + 1fr (a chart beside a ranked list or facts);
 *                   stacks below 1280px.
 *   `halves`      — two peers (e.g. a chart and its table); stack below 1280px.
 *   `table-chart` — 5fr + 4fr: a table of several figure columns beside
 *                   its history chart, so every row keeps its name and the
 *                   chart keeps room for its lines; stacks below 1280px.
 *   `list-detail` — a selectable list beside the selected item's evidence,
 *                   from 981px; the columns align to the top.
 *
 * Grids never nest a second AppGrid and never set widths on their children.
 */
const LAYOUT = {
  pair: 'column-split:grid-cols-2 items-start',
  thirds: 'column-split:grid-cols-3 items-start',
  'main-aside': 'column-wide:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] items-start',
  'aside-main': 'column-wide:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] items-start',
  halves: 'column-wide:grid-cols-2 items-start',
  slips: 'grid-cols-[repeat(auto-fill,minmax(min(100%,17.5rem),1fr))]',
} as const;

type AppGridLayout = keyof typeof LAYOUT;

type GridElement = 'div' | 'ul' | 'ol' | 'dl' | 'section';

export function AppGrid({
  as = 'div',
  layout,
  children,
  ...props
}: Readonly<
  Omit<HTMLAttributes<HTMLElement>, 'className' | 'style'> & {
    as?: GridElement;
    layout: AppGridLayout;
  }
>) {
  const gap = useOnPage() ? 'gap-section' : 'gap-panel-inset';
  return createElement(
    as,
    {
      ...props,
      'data-app-grid': layout,
      className: cn('grid min-w-0 grid-cols-1 *:min-w-0', gap, LAYOUT[layout]),
    },
    children,
  );
}
