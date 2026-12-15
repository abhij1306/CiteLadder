import { createContext, useContext, useLayoutEffect, useRef, useState, type Ref } from 'react';

import {
  columnLayout,
  fitFloor,
  isFlexible,
  withEdges,
  type ColumnWidths,
  type DataTableColumn,
} from '@/components/ui/data-table-columns';
import { cn } from '@/lib/utils';

export type FitColumn = Readonly<{ floor: number; low: boolean }>;

const tableFloor = (columns: readonly FitColumn[], select: number) =>
  columns.reduce((sum, column) => sum + column.floor, select);

export function fitFloors({
  probe,
  rendered,
  flexible,
}: Readonly<{
  probe: readonly number[];
  rendered: readonly (number | undefined)[];
  flexible: readonly boolean[];
}>): number[] {
  return probe.map((floor, index) =>
    flexible[index] ? floor : Math.max(floor, rendered[index] ?? 0),
  );
}

export function hiddenLowColumns({
  columns,
  select,
  frame,
}: Readonly<{ columns: readonly FitColumn[]; select: number; frame: number }>): number[] {
  const hidden = new Set<number>();
  const lowFromEnd = columns.flatMap((column, index) => (column.low ? [index] : [])).reverse();
  for (const index of lowFromEnd) {
    const shown = columns.filter((_, at) => !hidden.has(at));
    if (tableFloor(shown, select) <= frame) break;
    hidden.add(index);
  }
  return [...hidden].sort((a, b) => a - b);
}

export const ShownColumnsContext = createContext<ReadonlySet<string> | undefined>(undefined);

export function useShownSpan(keys: readonly string[]): number {
  const shown = useContext(ShownColumnsContext);
  return shown ? keys.filter((key) => shown.has(key)).length : keys.length;
}

const columnSignature = (columns: readonly DataTableColumn[]) =>
  JSON.stringify(
    columns.map((column) => [
      column.key,
      column.label,
      column.sublabel,
      column.kind,
      column.width,
      column.priority,
      column.desktopOnly,
      column.hideLabel,
      column.order,
      column.sort !== undefined,
    ]),
  );

const sameList = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

export function useFittedColumns({
  columns,
  selection,
  scope,
  widths,
}: Readonly<{
  columns: readonly DataTableColumn[];
  selection: boolean;
  scope: string;
  widths: ColumnWidths;
}>) {
  const frameRef = useRef<HTMLDivElement>(null);
  const probeRef = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState<readonly number[]>([]);
  const hiddenRef = useRef<readonly number[]>([]);
  const renderedRef = useRef(new Map<string, number>());
  const hasLow = columns.some((column) => column.priority === 'low');
  const signature = columnSignature(columns);
  const [fit, setFit] = useState({ signature, columns });
  if (fit.signature !== signature) setFit({ signature, columns });
  const measured = fit.columns;

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const probe = probeRef.current;
    if (!hasLow || !frame || !probe || typeof ResizeObserver === 'undefined') {
      setHidden((previous) => (previous.length ? [] : previous));
      return;
    }
    const rendered = renderedRef.current;
    const update = () => {
      const style = getComputedStyle(frame);
      const width =
        frame.clientWidth -
        Number.parseFloat(style.paddingLeft) -
        Number.parseFloat(style.paddingRight);
      if (width <= 0) return;
      const [select = 0, ...floors] = [...probe.children].map(
        (child) => child.getBoundingClientRect().width,
      );
      const heads = frame.querySelector('thead tr')?.children;
      const offset = selection ? 1 : 0;
      measured
        .filter((_, index) => !hiddenRef.current.includes(index))
        .forEach((column, at) => {
          const head = heads?.item(at + offset)?.getBoundingClientRect().width;
          if (head) rendered.set(column.key, head);
        });
      const fitted = fitFloors({
        probe: floors,
        rendered: measured.map((column) => rendered.get(column.key)),
        flexible: measured.map(isFlexible),
      });
      const next = hiddenLowColumns({
        columns: measured.map((column, index) => ({
          floor: fitted[index] ?? 0,
          low: column.priority === 'low',
        })),
        select: selection ? select : 0,
        frame: width,
      });
      hiddenRef.current = next;
      setHidden((previous) => (sameList(previous, next) ? previous : next));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(frame);
    const table = frame.querySelector('table');
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, [measured, hasLow, selection]);

  const hiddenSet = new Set(hidden);
  const shown = columns.filter((_, index) => !hiddenSet.has(index));
  return {
    frameRef,
    shown,
    shownKeys: new Set(shown.map((column) => column.key)),
    layout: columnLayout({ columns, hidden, selection, scope, widths }),
    probe: hasLow ? <FloorProbe ref={probeRef} columns={columns} selection={selection} /> : null,
  };
}

function FloorProbe({
  ref,
  columns,
  selection,
}: Readonly<{
  ref: Ref<HTMLDivElement>;
  columns: readonly DataTableColumn[];
  selection: boolean;
}>) {
  return (
    <div
      ref={ref}
      aria-hidden
      className="pointer-events-none invisible absolute h-0 overflow-hidden"
    >
      <div className="w-10" />
      {withEdges(columns, selection).map(({ column, edge }) => (
        <div
          key={column.key}
          className={cn('w-(--floor)', column.desktopOnly && 'desktop:block hidden')}
          style={{ '--floor': fitFloor(column, edge) }}
        />
      ))}
    </div>
  );
}
