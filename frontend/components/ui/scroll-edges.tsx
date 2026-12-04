import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

import { ChevronLeft, ChevronRight } from '@/lib/icons';
import { scrollBehavior } from '@/lib/accessibility/use-reduced-motion';
import { Icon } from '@/components/ui/icon';

type ScrollEdges = Readonly<{ start: boolean; end: boolean }>;

const NO_EDGES: ScrollEdges = { start: false, end: false };

function edgesOf(node: HTMLElement): ScrollEdges {
  const hidden = node.scrollWidth - node.clientWidth;
  if (hidden <= 1) return NO_EDGES;
  const scrolled = Math.abs(node.scrollLeft);
  return { start: scrolled > 1, end: scrolled < hidden - 1 };
}

function useScrollEdges(ref: RefObject<HTMLElement | null>): ScrollEdges {
  const [edges, setEdges] = useState(NO_EDGES);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const update = () => {
      const next = edgesOf(node);
      setEdges((current) =>
        current.start === next.start && current.end === next.end ? current : next,
      );
    };
    node.addEventListener('scroll', update, { passive: true });
    const resized = new ResizeObserver(update);
    resized.observe(node);
    if (node.firstElementChild) resized.observe(node.firstElementChild);
    const shown = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) update();
    });
    shown.observe(node);
    return () => {
      node.removeEventListener('scroll', update);
      resized.disconnect();
      shown.disconnect();
    };
  }, [ref]);
  return edges;
}

export type ScrollRegionProps = Readonly<{
  'data-scroll-content': '';
  tabIndex?: 0;
  role?: 'region';
  'aria-label'?: string;
}>;

const STEP_SHARE = 0.8;

export function useScrollFrame({
  label,
  start = true,
}: Readonly<{ label?: string; start?: boolean }>) {
  const ref = useRef<HTMLDivElement>(null);
  const edges = useScrollEdges(ref);
  const scrolls = edges.start || edges.end;
  const region: ScrollRegionProps =
    label && scrolls
      ? { 'data-scroll-content': '', tabIndex: 0, role: 'region', 'aria-label': label }
      : { 'data-scroll-content': '' };
  const step = (direction: 1 | -1) => {
    const node = ref.current;
    if (!node) return;
    node.scrollBy({ left: direction * node.clientWidth * STEP_SHARE, behavior: scrollBehavior() });
  };
  const frame = {
    'data-scroll-frame': '',
    'data-scroll-start': (start && edges.start) || undefined,
    'data-scroll-end': edges.end || undefined,
  } as const;
  return { ref, region, edges, scrolls, step, frame };
}

export type ScrollFrameState = ReturnType<typeof useScrollFrame>;

export function ScrollFrame({
  label,
  children,
}: Readonly<{
  label?: string;
  children: (ref: RefObject<HTMLDivElement | null>, region: ScrollRegionProps) => ReactNode;
}>) {
  const state = useScrollFrame({ label });
  const edge = (side: 'start' | 'end') =>
    state.edges[side] ? (
      <ScrollStep side={side} onStep={() => state.step(side === 'end' ? 1 : -1)} />
    ) : null;
  return (
    <div {...state.frame} className="inline-flex max-w-full min-w-0 shrink-0 items-center">
      {edge('start')}
      <div className="flex min-w-0 flex-1">{children(state.ref, state.region)}</div>
      {edge('end')}
    </div>
  );
}

function ScrollStep({ side, onStep }: Readonly<{ side: 'start' | 'end'; onStep: () => void }>) {
  const Glyph = side === 'start' ? ChevronLeft : ChevronRight;
  return (
    <button
      type="button"
      tabIndex={-1}
      data-scroll-step={side}
      aria-label={side === 'start' ? 'Scroll back' : 'Scroll forward'}
      onClick={onStep}
      className="text-ink-2 hover:text-ink hover:overlay-hover rounded-control min-h-control-md min-w-control-sm duration-fast grid shrink-0 place-items-center transition-colors pointer-coarse:hidden"
    >
      <Icon icon={Glyph} size="flush" />
    </button>
  );
}
