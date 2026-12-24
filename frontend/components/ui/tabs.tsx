import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import * as TabsPrimitive from '@radix-ui/react-tabs';

import { Inline } from '@/components/ui/layout';
import { ScrollFrame } from '@/components/ui/scroll-edges';
import { TabHeadSlotContext } from '@/components/ui/tab-head-slot';
import { useOnPage } from '@/components/ui/section';
import {
  SEGMENT_CURRENT,
  SEGMENT_FACE,
  SEGMENT_TRACK,
  sidebarNavRowClasses,
} from '@/components/ui/sidebar';
import { MEDIA } from '@/lib/breakpoints';
import { scrollToPanelStart } from '@/lib/use-held-scroll';
import { useMediaQuery } from '@/lib/use-media-query';
import { formatCount } from '@/lib/format';
import { cn } from '@/lib/utils';
import './tabs.css';
import { textRoleClass } from '@/components/ui/text-role';

const TAB_STRIP =
  'relative inline-flex max-w-full shrink-0 items-stretch overflow-x-auto scrollbar-none [&::-webkit-scrollbar]:hidden';

const REVEAL_PADDING = 32;

const SELECTED_ITEM =
  '[data-tab-face]:is([aria-selected="true"], [aria-checked="true"], [data-selected])';

function revealItem(list: HTMLElement, item: HTMLElement) {
  const wrap = list.parentElement;
  const view =
    list.clientWidth -
    (wrap?.previousElementSibling ? 0 : (wrap?.nextElementSibling?.clientWidth ?? 0));
  const pad = Math.max(0, Math.min(REVEAL_PADDING, (view - item.offsetWidth) / 2));
  const start = Math.max(0, item.offsetLeft - pad);
  const left = list.scrollLeft;
  list.scrollLeft =
    left > start
      ? start
      : Math.max(left, Math.min(start, start + item.offsetWidth + 2 * pad - view));
}

function useRevealSelected(selected: string | null) {
  const strip = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const list = strip.current;
    const item = list?.querySelector<HTMLElement>(SELECTED_ITEM);
    if (list && item) revealItem(list, item);
  }, [selected]);
  return strip;
}

function placeGlider(strip: HTMLElement, bar: HTMLElement) {
  const box = strip.querySelector<HTMLElement>(SELECTED_ITEM)?.getBoundingClientRect();
  if (!box || box.width === 0) {
    delete strip.dataset.tabGlide;
    return;
  }
  const placed = 'tabGlide' in strip.dataset;
  if (!placed) bar.style.transition = 'none';
  const start = box.left - strip.getBoundingClientRect().left - strip.clientLeft + strip.scrollLeft;
  bar.style.translate = `${start}px`;
  bar.style.width = `${box.width}px`;
  strip.dataset.tabGlide = '';
  if (placed) return;
  bar.getBoundingClientRect();
  bar.style.transition = '';
}

function useTabGlider(
  strip: RefObject<HTMLDivElement | null>,
  { selected, count }: Readonly<{ selected: string | null; count: number }>,
) {
  const glider = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const list = strip.current;
    const bar = glider.current;
    if (!list || !bar) return;
    const place = () => placeGlider(list, bar);
    place();
    if (typeof ResizeObserver === 'undefined') return;
    const resized = new ResizeObserver(place);
    resized.observe(list);
    for (const tab of list.querySelectorAll('[data-tab-face]')) resized.observe(tab);
    return () => resized.disconnect();
  }, [strip, selected, count]);
  return glider;
}

const TAB_GLIDER =
  'bg-nav-bar h-nav-bar duration-slide ease-fluid pointer-events-none absolute bottom-0 left-0 opacity-0 transition-[translate,width] motion-reduce:transition-none';

const TAB_KIND = {
  tab: {
    base: 'min-h-control-md self-stretch px-4',
    rest: undefined,
    current: 'tab-line',
  },
  segment: {
    base: cn(SEGMENT_FACE, 'rounded-tray-item px-segment-x'),
    rest: 'not-disabled:hover:overlay-hover not-disabled:active:overlay-pressed',
    current: SEGMENT_CURRENT,
  },
} as const;

export function tabFace({
  kind,
  selected,
  className,
}: Readonly<{ kind: keyof typeof TAB_KIND; selected: boolean; className?: string }>) {
  return cn(
    textRoleClass('label'),
    'focus-ring-inset relative inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-disabled',
    TAB_KIND[kind].base,
    selected
      ? TAB_KIND[kind].current
      : cn('text-ink-2 not-disabled:hover:text-ink', TAB_KIND[kind].rest),
    className,
  );
}

export const TAB_BASELINE = 'shadow-[inset_0_-1px_0_var(--color-rule)]';

const STRIP_ROW = {
  page: 'min-h-page-tabs',
  section: SEGMENT_TRACK,
} as const;

export function ControlCount({ count, upTo }: Readonly<{ count: number; upTo?: number }>) {
  const text = ` (${formatCount(count)})`;
  if (upTo === undefined || upTo <= count)
    return <span className="text-ink-2 tabular-nums">{text}</span>;
  return (
    <span className="text-ink-2 inline-grid text-start tabular-nums">
      <span className="col-start-1 row-start-1">{text}</span>
      <span
        aria-hidden
        data-size={` (${formatCount(upTo)})`}
        className="invisible col-start-1 row-start-1 after:content-[attr(data-size)]"
      />
    </span>
  );
}

type TabItem<T extends string> = {
  value: T;
  label: ReactNode;
  count?: number;
  disabled?: boolean;
};
const ActiveTabContext = createContext<string | null>(null);

export const HeldPanelsContext = createContext(false);
const PanelStackContext = createContext(false);

type TabStripProps<T extends string> = {
  items: readonly TabItem<T>[];
  ariaLabel: string;
  onIntent?: (value: T) => void;
};

type TabsProps<T extends string> = TabStripProps<T> & {
  value: T;
  onValueChange: (value: T) => void;
  children?: ReactNode;
  spaced?: boolean;
  heading?: ReactNode;
  actions?: ReactNode;
};

const TABS_LAYOUT = {
  flow: undefined,
  'drawer-split':
    'desktop:mt-3 desktop:grid-cols-[184px_minmax(0,1fr)] desktop:grid-rows-none grid min-h-0 flex-1 grid-cols-1 grid-rows-[auto_minmax(0,1fr)]',
  spaced: 'grid min-w-0 gap-workspace',
} as const;

export function TabsRoot<T extends string>({
  value,
  onValueChange,
  orientation,
  layout = 'flow',
  className,
  children,
}: Readonly<{
  value: T;
  onValueChange: (value: T) => void;
  orientation?: 'vertical';
  layout?: keyof typeof TABS_LAYOUT;
  className?: string;
  children: ReactNode;
}>) {
  const inPanel = !useOnPage();
  const railed = useMediaQuery(MEDIA.desktop) && orientation === 'vertical';
  const root = useRef<HTMLDivElement>(null);
  const picked = useRef(false);
  useLayoutEffect(() => {
    if (picked.current) scrollToPanelStart(root.current);
    picked.current = false;
  }, [value]);
  return (
    <ActiveTabContext value={value}>
      <TabsPrimitive.Root
        ref={root}
        value={value}
        onValueChange={(next) => {
          picked.current = true;
          onValueChange(next as T);
        }}
        orientation={railed ? 'vertical' : 'horizontal'}
        data-slot-host={inPanel && orientation !== 'vertical' ? '' : undefined}
        className={cn(TABS_LAYOUT[layout], className)}
      >
        {children}
      </TabsPrimitive.Root>
    </ActiveTabContext>
  );
}

export type TabRowProps<T extends string = string> = Readonly<
  Pick<TabStripProps<T>, 'items' | 'ariaLabel' | 'onIntent'>
>;

export function TabRow<T extends string>({ items, ariaLabel, onIntent }: TabRowProps<T>) {
  return <TabStrip kind="page" items={items} ariaLabel={ariaLabel} onIntent={onIntent} />;
}

const RAIL_LIST = 'flex min-w-0 flex-col gap-0.5';
const RAIL_DISABLED = 'disabled:pointer-events-none disabled:opacity-disabled';

type PlainTabRowProps<T extends string> = Omit<TabRowProps<T>, 'onIntent'>;

export function TabRail<T extends string>({ items, ariaLabel }: PlainTabRowProps<T>) {
  const active = useContext(ActiveTabContext);
  if (!useMediaQuery(MEDIA.desktop)) return <TabRow items={items} ariaLabel={ariaLabel} />;
  return (
    <TabsPrimitive.List aria-label={ariaLabel} className={RAIL_LIST}>
      {items.map((item) => (
        <TabsPrimitive.Trigger
          key={item.value}
          value={item.value}
          disabled={item.disabled}
          onKeyDown={pageKeyScrollsPage}
          className={sidebarNavRowClasses(item.value === active, RAIL_DISABLED)}
        >
          <span className="truncate">{item.label}</span>
          {item.count === undefined ? null : <ControlCount count={item.count} />}
        </TabsPrimitive.Trigger>
      ))}
    </TabsPrimitive.List>
  );
}

export function HeldTabRail({
  labels,
  selected,
}: Readonly<{ labels: readonly string[]; selected?: string }>) {
  const current = selected !== undefined && labels.includes(selected) ? selected : labels[0];
  if (!useMediaQuery(MEDIA.desktop)) return <HeldTabRow labels={labels} selected={selected} />;
  return (
    <div aria-hidden data-held-tabs="" className={cn('pointer-events-none', RAIL_LIST)}>
      {labels.map((label) => (
        <span
          key={label}
          data-selected={label === current || undefined}
          className={sidebarNavRowClasses(label === current)}
        >
          <span className="truncate">{label}</span>
        </span>
      ))}
    </div>
  );
}

export function HeldTabRow({
  labels,
  selected,
  counted = false,
}: Readonly<{ labels: readonly string[]; selected?: string; counted?: boolean }>) {
  const current = selected !== undefined && labels.includes(selected) ? selected : labels[0];
  return (
    <div
      aria-hidden
      data-held-tabs=""
      className={cn(TAB_STRIP, STRIP_ROW.page, 'pointer-events-none')}
    >
      {labels.map((label) => (
        <span
          key={label}
          data-selected={label === current || undefined}
          data-tab-face="line"
          className={tabFace({ kind: 'tab', selected: label === current })}
        >
          {label}
          {counted ? <HeldCount /> : null}
        </span>
      ))}
    </div>
  );
}

function HeldCount() {
  return (
    <span className="relative text-transparent tabular-nums">
      {'(00)'}
      <span className="bg-well rounded-control absolute inset-x-0 top-1/2 h-3 -translate-y-1/2" />
    </span>
  );
}

const PAGE_KEY: Readonly<Record<string, number>> = { PageUp: -1, PageDown: 1 };

function scrollParent(from: HTMLElement): Element {
  for (let node = from.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) {
      return node;
    }
  }
  return document.scrollingElement ?? document.documentElement;
}

function pageKeyScrollsPage(event: KeyboardEvent<HTMLElement>) {
  const direction = PAGE_KEY[event.key];
  if (direction === undefined) return;
  event.preventDefault();
  const scroller = scrollParent(event.currentTarget);
  scroller.scrollBy({ top: direction * 0.9 * scroller.clientHeight });
}

function TabStrip<T extends string>({
  items,
  ariaLabel,
  onIntent,
  kind = 'section',
}: Readonly<TabStripProps<T> & { kind?: keyof typeof STRIP_ROW }>) {
  const active = useContext(ActiveTabContext);
  const strip = useRevealSelected(active);
  const glider = useTabGlider(strip, { selected: active, count: items.length });
  return (
    <ScrollFrame>
      {(ref, region) => (
        <TabsPrimitive.List
          {...region}
          ref={(node) => {
            ref.current = node;
            strip.current = node;
          }}
          aria-label={ariaLabel}
          data-segmented-track={kind === 'section' ? '' : undefined}
          className={cn(TAB_STRIP, STRIP_ROW[kind])}
        >
          {kind === 'page' ? (
            <span ref={glider} aria-hidden data-tab-glider="" className={TAB_GLIDER} />
          ) : null}
          {items.map((item) => (
            <TabsPrimitive.Trigger
              key={item.value}
              value={item.value}
              disabled={item.disabled}
              onMouseEnter={() => onIntent?.(item.value)}
              onKeyDown={pageKeyScrollsPage}
              onFocus={(event) => {
                onIntent?.(item.value);
                if (strip.current) revealItem(strip.current, event.currentTarget);
              }}
              data-tab-face={kind === 'page' ? 'line' : 'pill'}
              className={tabFace({
                kind: kind === 'page' ? 'tab' : 'segment',
                selected: item.value === active,
              })}
            >
              {item.label}
              {item.count === undefined ? null : <ControlCount count={item.count} />}
            </TabsPrimitive.Trigger>
          ))}
        </TabsPrimitive.List>
      )}
    </ScrollFrame>
  );
}

export function Tabs<T extends string>({
  value,
  onValueChange,
  children,
  spaced = false,
  heading,
  actions,
  ...bar
}: Readonly<TabsProps<T>>) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const held = useContext(HeldPanelsContext);
  return (
    <TabsRoot value={value} onValueChange={onValueChange} layout={spaced ? 'spaced' : 'flow'}>
      <Inline data-tab-head="" wrap gap="group">
        {heading ? <Inline box="fill">{heading}</Inline> : null}
        <TabStrip {...bar} />
        <Inline
          ref={setSlot}
          data-tab-head-controls=""
          wrap
          justify="end"
          hideEmpty
          box={heading ? 'auto' : 'fill'}
        >
          {actions}
        </Inline>
      </Inline>
      <TabHeadSlotContext value={slot}>
        <PanelStackContext value={held}>
          {held ? <TabStack>{children}</TabStack> : children}
        </PanelStackContext>
      </TabHeadSlotContext>
    </TabsRoot>
  );
}

const TAB_PANEL_BOX = {
  block: undefined,
  shrink: 'min-w-0',
  'fill-column': 'flex min-h-0 flex-1 flex-col',
  stacked: 'col-start-1 row-start-1',
  held: 'col-start-1 row-start-1 self-start',
} as const;

export function TabStack({ children }: Readonly<{ children: ReactNode }>) {
  return <div className="grid">{children}</div>;
}

export function PillTabRow<T extends string>({ items, ariaLabel }: PlainTabRowProps<T>) {
  return <TabStrip kind="section" items={items} ariaLabel={ariaLabel} />;
}

export function TabPanel({
  value,
  box = 'block',
  children,
  forceMount,
}: Readonly<{
  value: string;
  box?: keyof typeof TAB_PANEL_BOX;
  children: ReactNode;
  forceMount?: true;
}>) {
  const activeValue = useContext(ActiveTabContext);
  const inPanel = !useOnPage();
  const stacked = useContext(PanelStackContext) && box === 'block';
  if (stacked) box = 'held';
  const held = box === 'held' || box === 'stacked';
  return (
    <TabsPrimitive.Content
      value={value}
      forceMount={stacked || forceMount}
      hidden={activeValue !== value}
      data-held-panel={held ? '' : undefined}
      data-slot-host={inPanel ? '' : undefined}
      tabIndex={-1}
      className={cn('outline-none', TAB_PANEL_BOX[box])}
    >
      {children}
    </TabsPrimitive.Content>
  );
}

const ARROW_DELTA: Readonly<Record<string, number>> = {
  ArrowRight: 1,
  ArrowDown: 1,
  ArrowLeft: -1,
  ArrowUp: -1,
};

const EDGE_KEY: Readonly<Record<string, 'first' | 'last'>> = { Home: 'first', End: 'last' };

export type SegmentedOption<T extends string> = Readonly<{
  value: T;
  label: string;
  count?: number;
  countUpTo?: number;
  detail?: string;
  hint?: ReactNode;
}>;

export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  id,
  'aria-describedby': describedBy,
  trailing,
}: Readonly<{
  value: T;
  onChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  ariaLabel?: string;
  id?: string;
  'aria-describedby'?: string;
  trailing?: ReactNode;
}>) {
  const buttonsRef = useRef<Array<HTMLButtonElement | null>>([]);
  const strip = useRevealSelected(value);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const tabStop = selectedIndex === -1 ? 0 : selectedIndex;

  const select = (next: number) => {
    const option = options[next];
    if (!option) return;
    onChange(option.value);
    buttonsRef.current[next]?.focus();
  };
  const move = (from: number, delta: number) =>
    select((from + delta + options.length) % options.length);

  return (
    <ScrollFrame>
      {(ref, region) => (
        <div
          {...region}
          ref={(node) => {
            ref.current = node;
            strip.current = node;
          }}
          data-segmented-track=""
          className={cn(TAB_STRIP, SEGMENT_TRACK)}
        >
          <div
            id={id}
            role="radiogroup"
            aria-label={ariaLabel}
            aria-describedby={describedBy}
            className="flex shrink-0 items-stretch gap-0.5"
          >
            {options.map((option, index) => {
              const selected = option.value === value;
              const segment = (
                <button
                  key={option.value}
                  ref={(node) => {
                    buttonsRef.current[index] = node;
                  }}
                  type="button"
                  // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
                  role="radio"
                  aria-checked={selected}
                  tabIndex={index === tabStop ? 0 : -1}
                  onClick={() => onChange(option.value)}
                  onKeyDown={(event) => {
                    const edge = EDGE_KEY[event.key];
                    const delta = ARROW_DELTA[event.key];
                    if (edge === undefined && delta === undefined) return;
                    event.preventDefault();
                    if (edge) select(edge === 'first' ? 0 : options.length - 1);
                    else if (delta !== undefined) move(index, delta);
                  }}
                  data-tab-face="pill"
                  className={tabFace({ kind: 'segment', selected })}
                >
                  {option.label}
                  {option.detail ? (
                    <span className="text-ink-2 font-plain">{` · ${option.detail}`}</span>
                  ) : null}
                  {option.count === undefined ? null : (
                    <ControlCount count={option.count} upTo={option.countUpTo} />
                  )}
                </button>
              );
              if (!option.hint) return segment;
              return (
                <span key={option.value} className="inline-flex shrink-0 items-center gap-1">
                  {segment}
                  {option.hint}
                </span>
              );
            })}
          </div>
          {trailing}
        </div>
      )}
    </ScrollFrame>
  );
}
