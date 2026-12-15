import {
  useEffect,
  useId,
  useRef,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type Ref,
} from 'react';

import { Slot } from '@radix-ui/react-slot';

import { IconButton } from '@/components/ui/button';
import {
  ChevronDown,
  ChevronsUpDown,
  PanelLeftClose,
  PanelLeftOpen,
  type IconGlyph,
} from '@/lib/icons-shell';
import { setSidebarCollapsed, useSidebarCollapsed } from '@/lib/sidebar-width';
import { cn } from '@/lib/utils';
import './sidebar.css';
import { textRoleClass } from '@/components/ui/text-role';

export function SidebarFrame({
  ident,
  mode,
  nav,
  foot,
  account,
}: Readonly<{
  ident: ReactNode;
  mode: ReactNode;
  nav: ReactNode;
  foot: ReactNode;
  account: ReactNode;
}>) {
  return (
    <div className="h-full overflow-hidden">
      <div
        data-sidebar-frame=""
        className="rail:in-data-[sidebar-state=expanded]:w-sidebar-compact shell:in-data-[sidebar-state=expanded]:w-sidebar rail:in-data-[sidebar-state=collapsed]:w-sidebar-rail labelled:gap-2 flex h-full flex-col gap-1 p-2"
      >
        <div
          data-sidebar-ident-cell=""
          className="labelled:h-masthead labelled:flex-row flex shrink-0 flex-col items-center gap-1 in-data-[nav-drawer]:pe-10"
        >
          {ident}
        </div>
        {mode}
        {nav}
        <div className="labelled:gap-0.5 border-rule flex shrink-0 flex-col border-t pt-2">
          <div className="labelled:flex-row labelled:items-center flex min-w-0 flex-col gap-0.5">
            <div className="labelled:flex-1 min-w-0">{foot}</div>
            <SidebarCollapseToggle />
          </div>
          {account}
        </div>
      </div>
    </div>
  );
}

const REVEAL_INSET = 32;

function revealCurrent(list: HTMLElement) {
  const current = list.querySelector<HTMLElement>('[aria-current="page"]');
  if (!current) return;
  const listBox = list.getBoundingClientRect();
  const rowBox = current.getBoundingClientRect();
  const inset = Math.max(0, Math.min(REVEAL_INSET, (listBox.height - rowBox.height) / 2));
  const above = listBox.top + inset - rowBox.top;
  const below = rowBox.bottom - (listBox.bottom - inset);
  if (above > 0) list.scrollTop -= above;
  else if (below > 0) list.scrollTop += below;
}

function placePill(nav: HTMLElement, pill: HTMLElement) {
  const current = nav.querySelector<HTMLElement>('[aria-current="page"]');
  if (!current) {
    delete nav.dataset.sidebarSlider;
    return;
  }
  const placed = 'sidebarSlider' in nav.dataset;
  const navBox = nav.getBoundingClientRect();
  const rowBox = current.getBoundingClientRect();
  if (!placed) pill.style.transition = 'none';
  pill.style.translate = `${rowBox.left - navBox.left}px ${rowBox.top - navBox.top}px`;
  pill.style.width = `${rowBox.width}px`;
  pill.style.height = `${rowBox.height}px`;
  nav.dataset.sidebarSlider = '';
  if (placed) return;
  pill.getBoundingClientRect();
  pill.style.transition = '';
}

export function SidebarScrollList({
  label,
  revealKey,
  children,
}: Readonly<{ label: string; revealKey: string; children: ReactNode }>) {
  const ref = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const list = ref.current;
    const nav = navRef.current;
    const pill = pillRef.current;
    if (!list || !nav || !pill) return;
    const settle = () => {
      revealCurrent(list);
      placePill(nav, pill);
    };
    settle();
    let live = true;
    void document.fonts?.ready.then(() => {
      if (live) settle();
    });
    const place = () => placePill(nav, pill);
    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    resized?.observe(nav);
    const moved = new MutationObserver(place);
    moved.observe(nav, { subtree: true, childList: true, attributeFilter: ['aria-current'] });
    return () => {
      live = false;
      resized?.disconnect();
      moved.disconnect();
    };
  }, [revealKey]);
  return (
    <div
      ref={ref}
      data-sidebar-scroll=""
      className="-mx-2 min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-1"
    >
      <nav ref={navRef} aria-label={label} className="relative flex flex-col gap-4">
        <span
          ref={pillRef}
          aria-hidden
          data-sidebar-pill=""
          className="rounded-nav bg-nav-active shadow-nav-bar duration-slide ease-fluid pointer-events-none absolute top-0 left-0 opacity-0 transition-[translate,width,height] motion-reduce:transition-none"
        />
        {children}
      </nav>
    </div>
  );
}

export function SidebarNavGroup({
  title,
  expanded = true,
  onToggle,
  children,
}: Readonly<{
  title?: string | null;
  expanded?: boolean;
  onToggle?: () => void;
  children: ReactNode;
}>) {
  const listId = useId();
  return (
    <div data-sidebar-group="" className="flex flex-col gap-0.5">
      {title ? (
        <button
          type="button"
          data-sidebar-group-toggle=""
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={onToggle}
          className="focus-ring text-caption-strong text-nav-section-ink hover:overlay-hover hover:text-ink rounded-control h-nav-row flex w-full min-w-0 items-center gap-2 px-2 text-left transition-colors"
        >
          <span className="min-w-0 truncate">{title}</span>
          <ChevronDown
            aria-hidden
            className={cn(
              'size-3.5 shrink-0 transition-transform motion-reduce:transition-none',
              !expanded && '-rotate-90',
            )}
          />
        </button>
      ) : null}
      <ul id={listId} aria-label={title ?? undefined} className="flex flex-col gap-0.5">
        {children}
      </ul>
    </div>
  );
}

export const SEGMENT_TRACK = 'rounded-track bg-segment-track border border-rule p-0.5';
export const SEGMENT_FACE = 'border border-transparent h-segment';
export const SEGMENT_CURRENT = 'bg-panel border-rule text-ink';

const CURRENT_FILL = 'bg-nav-current shadow-card';
const CURRENT_TILE =
  'shadow-nav-bar bg-nav-active text-nav-current-ink [&_svg]:text-nav-current-ink';
const AT_REST = 'text-ink-2 hover:overlay-hover hover:text-ink active:overlay-pressed';
const NAV_AT_REST = 'text-nav-ink [&_svg]:text-nav-icon hover:overlay-hover active:overlay-pressed';

export function sidebarNavRowClasses(active: boolean, className?: string) {
  return cn(
    textRoleClass('plain'),
    'focus-ring rounded-nav relative flex h-nav-row w-full min-w-0 shrink-0 items-center gap-2 px-2 text-left transition-colors',
    active ? CURRENT_TILE : NAV_AT_REST,
    className,
  );
}

export function SidebarNavRowContent({
  icon: Icon,
  label,
  count,
}: Readonly<{ icon: IconGlyph; label: string; count?: ReactNode }>) {
  return (
    <>
      <Icon className="shrink-0" aria-hidden />
      <span data-sidebar-text="title" className="min-w-0 flex-1 truncate">
        {label}
      </span>
      {count == null ? null : (
        <span className="w-[4ch] shrink-0 text-right tabular-nums">{count}</span>
      )}
    </>
  );
}

const RAIL_BUTTON = cn(
  'focus-ring rounded-control relative flex size-rail-button shrink-0 items-center justify-center transition-colors [&_svg]:size-nav-icon',
  'data-[state=open]:overlay-pressed',
);

type FaceProps = Readonly<ComponentPropsWithoutRef<'span'> & { asChild?: boolean }>;

export function SidebarRowFace({
  active,
  still = false,
  asChild = false,
  ...props
}: FaceProps & Readonly<{ active: boolean; still?: boolean }>) {
  const Root = asChild ? Slot : 'span';
  return (
    <Root
      {...props}
      className={sidebarNavRowClasses(active, still ? 'pointer-events-none' : undefined)}
    />
  );
}

export function SidebarRailFace({
  current,
  asChild = false,
  ...props
}: FaceProps & Readonly<{ current: boolean }>) {
  const Root = asChild ? Slot : 'span';
  return (
    <Root
      {...props}
      className={cn(RAIL_BUTTON, 'rounded-nav', current ? CURRENT_TILE : NAV_AT_REST)}
    />
  );
}

export function SidebarModeTrack({
  rail,
  as: Root = 'div',
  ...props
}: Readonly<ComponentPropsWithoutRef<'div'> & { rail: boolean; as?: 'div' | 'nav' }>) {
  return (
    <Root
      {...props}
      className={
        rail ? 'flex flex-col items-center' : cn(SEGMENT_TRACK, 'flex w-full min-w-0 shrink-0')
      }
    />
  );
}

export function SidebarModeSegment({
  current,
  rail,
  asChild = false,
  ...props
}: FaceProps & Readonly<{ current: boolean; rail: boolean }>) {
  const Root = asChild ? Slot : 'span';
  const shape = rail
    ? RAIL_BUTTON
    : cn(
        SEGMENT_FACE,
        textRoleClass('label'),
        'focus-ring rounded-tray-item relative flex min-w-0 flex-1 basis-0 items-center justify-center px-segment-x transition-colors',
      );
  if (rail) return <Root {...props} className={cn(shape, current ? CURRENT_TILE : AT_REST)} />;
  return <Root {...props} className={cn(shape, current ? SEGMENT_CURRENT : AT_REST)} />;
}

export function SidebarFootList({
  rail,
  children,
}: Readonly<{ rail: boolean; children: ReactNode }>) {
  return (
    <ul className={rail ? 'flex flex-col items-center' : 'flex flex-col gap-0.5'}>{children}</ul>
  );
}

export function SidebarRowLabel({
  muted,
  children,
}: Readonly<{ muted: boolean; children: ReactNode }>) {
  return <span className={cn('truncate', muted && 'text-ink-2')}>{children}</span>;
}

export function SidebarMarkPlaceholder() {
  return <span aria-hidden className="bg-well rounded-mark size-5 shrink-0" />;
}

export function RailFlyoutSlot({ children }: Readonly<{ children: ReactNode }>) {
  return <div className="px-2 py-1">{children}</div>;
}

export function SidebarRailList({
  label,
  children,
}: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <nav
      aria-label={label}
      className="min-h-0 flex-1 scrollbar-none overflow-y-auto overscroll-contain [&::-webkit-scrollbar]:hidden"
    >
      <ul className="flex flex-col items-center">{children}</ul>
    </nav>
  );
}

export function SidebarIdentButton({
  lead,
  title,
  meta,
  current = false,
  pending = false,
  ref,
  className,
  ...props
}: Readonly<
  Omit<ComponentPropsWithoutRef<'button'>, 'title'> & {
    lead: ReactNode;
    title: string;
    meta?: string;
    current?: boolean;
    pending?: boolean;
    ref?: Ref<HTMLButtonElement>;
  }
>) {
  return (
    <button
      ref={ref}
      type="button"
      data-sidebar-ident=""
      aria-current={current ? 'page' : undefined}
      className={cn(
        'focus-ring text-ink not-data-[state=open]:hover:overlay-hover data-[state=open]:overlay-pressed disabled:opacity-disabled labelled:w-full labelled:h-control-lg labelled:justify-start labelled:gap-3 labelled:px-nav-row-x rounded-control flex h-rail-button w-rail-button min-w-0 items-center justify-center gap-nav-gap text-left transition-colors disabled:pointer-events-none',
        current && CURRENT_FILL,
        className,
      )}
      {...props}
    >
      <span data-sidebar-lead="" className="flex w-6 shrink-0 justify-center *:shrink-0">
        {lead}
      </span>
      <span className="labelled:flex hidden min-w-0 flex-1 flex-col">
        {pending ? (
          <>
            <span aria-hidden className="bg-well rounded-control my-0.5 block h-4 w-24" />
            <span aria-hidden className="bg-well rounded-control block h-3 w-16" />
          </>
        ) : (
          <>
            <span data-sidebar-text="title" className={cn(textRoleClass('label'), 'truncate')}>
              {title}
            </span>
            {meta ? (
              <span
                data-sidebar-text="meta"
                className={cn(textRoleClass('caption'), '-mt-0.5 truncate')}
              >
                {meta}
              </span>
            ) : null}
          </>
        )}
      </span>
      <ChevronsUpDown
        className="text-ink-2 labelled:block size-nav-icon hidden shrink-0"
        aria-hidden
      />
    </button>
  );
}

function SidebarCollapseToggle() {
  const collapsed = useSidebarCollapsed();
  return (
    <IconButton
      icon={collapsed ? PanelLeftOpen : PanelLeftClose}
      label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      shortcut={COLLAPSE_SHORTCUT}
      tooltipSide={collapsed ? 'right' : 'top'}
      aria-keyshortcuts="Meta+Backslash Control+Backslash"
      onClick={() => setSidebarCollapsed(!collapsed)}
      box="rail-toggle"
    />
  );
}

const COLLAPSE_SHORTCUT = 'Ctrl \\';
