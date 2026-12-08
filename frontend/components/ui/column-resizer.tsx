import { useRef } from 'react';

const MIN_COLUMN_WIDTH = 64;

type ColumnResize = Readonly<{
  width: number | undefined;
  onResize: (width: number | null) => void;
}>;

function headWidth(node: HTMLElement) {
  return node.closest('th')?.getBoundingClientRect().width ?? 0;
}

export function ColumnResizer({ width, onResize }: ColumnResize) {
  const drag = useRef<{ x: number; start: number } | null>(null);
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-hidden
      data-column-resizer=""
      className="z-raised absolute inset-y-0 end-0 w-2 cursor-col-resize touch-none"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={() => onResize(null)}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, start: width ?? headWidth(event.currentTarget) };
      }}
      onPointerMove={(event) => {
        if (!drag.current) return;
        const next = drag.current.start + event.clientX - drag.current.x;
        onResize(Math.max(MIN_COLUMN_WIDTH, Math.round(next)));
      }}
      onLostPointerCapture={() => {
        drag.current = null;
      }}
    />
  );
}
