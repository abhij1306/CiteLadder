import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';

import { Button, IconButton } from '@/components/ui/button';
import { useScrollFrame } from '@/components/ui/scroll-edges';
import { TitleCount } from '@/components/ui/section';
import { ChevronLeft, ChevronRight } from '@/lib/icons-shell';
import { cn } from '@/lib/utils';

const DRAG_SLOP = 4;

function useDragScroll() {
  const dragged = useRef(false);
  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === 'touch' || event.button !== 0) return;
    const rail = event.currentTarget;
    const startX = event.clientX;
    const startLeft = rail.scrollLeft;
    dragged.current = false;
    const move = (next: globalThis.PointerEvent) => {
      const distance = next.clientX - startX;
      if (!dragged.current && Math.abs(distance) < DRAG_SLOP) return;
      if (!dragged.current) {
        dragged.current = true;
        rail.setAttribute('data-dragging', '');
      }
      rail.scrollLeft = startLeft - distance;
    };
    const end = () => {
      rail.removeAttribute('data-dragging');
      globalThis.removeEventListener('pointermove', move);
      globalThis.removeEventListener('pointerup', end);
      globalThis.removeEventListener('pointercancel', end);
    };
    globalThis.addEventListener('pointermove', move);
    globalThis.addEventListener('pointerup', end);
    globalThis.addEventListener('pointercancel', end);
  };
  const onClickCapture = (event: MouseEvent<HTMLElement>) => {
    if (!dragged.current) return;
    dragged.current = false;
    event.preventDefault();
    event.stopPropagation();
  };
  const onDragStart = (event: MouseEvent<HTMLElement>) => event.preventDefault();
  return { onPointerDown, onClickCapture, onDragStart };
}

function revealCard(rail: HTMLElement, key: string) {
  const card = [...rail.querySelectorAll<HTMLElement>('[data-card-key]')].find(
    (node) => node.dataset.cardKey === key,
  );
  if (!card) return;
  const left = card.offsetLeft - (rail.clientWidth - card.offsetWidth) / 2;
  rail.scrollLeft = left;
}

export function CardRail({
  title,
  count,
  label,
  active,
  children,
}: Readonly<{
  title: string;
  count: number;
  label: string;
  active: string | null;
  children: ReactNode;
}>) {
  const [expanded, setExpanded] = useState(false);
  const { ref, region, edges, scrolls, step, frame } = useScrollFrame({ label });
  const drag = useDragScroll();
  useEffect(() => {
    if (ref.current && active && !expanded) revealCard(ref.current, active);
  }, [ref, active, expanded]);
  return (
    <section {...(expanded ? {} : frame)} className="flex min-w-0 flex-col gap-2">
      <header className="min-h-control-md flex min-w-0 items-center gap-2">
        <h3 className="font-emphasis me-auto">
          {title}
          <TitleCount count={count || undefined} />
        </h3>
        {scrolls || expanded ? (
          <Button variant="quiet" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? 'Show less' : `View all (${count})`}
          </Button>
        ) : null}
        {scrolls && !expanded ? (
          <>
            <IconButton
              icon={ChevronLeft}
              label="Previous cards"
              tooltip={false}
              disabled={!edges.start}
              onClick={() => step(-1)}
            />
            <IconButton
              icon={ChevronRight}
              label="Next cards"
              tooltip={false}
              disabled={!edges.end}
              onClick={() => step(1)}
            />
          </>
        ) : null}
      </header>
      <div
        ref={ref}
        {...region}
        {...(expanded ? {} : drag)}
        className={cn(
          'focus-ring-inset relative min-w-0',
          !expanded &&
            'scrollbar-none motion-safe:scroll-smooth data-dragging:scroll-auto cursor-grab snap-x snap-proximity overflow-x-auto overscroll-x-contain [&::-webkit-scrollbar]:hidden data-dragging:cursor-grabbing data-dragging:snap-none data-dragging:select-none',
        )}
      >
        <ol aria-label={label} className={cn('flex min-w-0 gap-2', expanded && 'flex-wrap')}>
          {children}
        </ol>
      </div>
    </section>
  );
}
