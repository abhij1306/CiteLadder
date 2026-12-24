import { useId, useRef, useState, type ReactNode } from 'react';

import { IconButton } from '@/components/ui/button';
import { Drawer } from '@/components/ui/drawer';
import { SidebarResizeHandle } from '@/components/ui/sidebar-resize-handle';
import { Menu } from '@/lib/icons-shell';
import { useSidebarCollapsed, useSidebarRail, useSidebarWidth } from '@/lib/sidebar-width';
import { useHeldScroll } from '@/lib/use-held-scroll';
import './app-shell.css';

const FRAME =
  'bg-ground text-ink grid h-dvh overflow-hidden grid-cols-1 rail:grid-cols-[var(--spacing-sidebar-compact)_minmax(0,1fr)] shell:grid-cols-[var(--spacing-sidebar)_minmax(0,1fr)] data-[sidebar-track=collapsed]:rail:grid-cols-[var(--spacing-sidebar-rail)_minmax(0,1fr)] transition-[grid-template-columns] duration-slide ease-fluid motion-reduce:transition-none has-[[data-dragging]]:transition-none';
const SIDEBAR_COLUMN = 'rail:block z-sticky relative hidden min-h-0 min-w-0';
const PANEL =
  '@container/main bg-page rail:ms-0 m-shell-inset relative flex min-h-0 min-w-0 flex-col overflow-y-auto overscroll-contain px-page-inline';
const PAGE = 'flex w-full min-w-0 flex-1 flex-col';

type SidebarState = 'collapsed' | 'expanded';

function useFrameState(): { width: string | undefined; track: SidebarState; state: SidebarState } {
  const width = useSidebarWidth();
  const collapsed = useSidebarCollapsed();
  const rail = useSidebarRail();
  return {
    width: width === null ? undefined : `${width}px`,
    track: collapsed ? 'collapsed' : 'expanded',
    state: rail ? 'collapsed' : 'expanded',
  };
}

export type ShellState = 'live' | 'loading' | 'held';

export function AppShellFrame({
  state: shellState = 'live',
  sidebar,
  children,
}: Readonly<{ state?: ShellState; sidebar: ReactNode; children: ReactNode }>) {
  const sidebarId = useId();
  const mainRef = useRef<HTMLElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  useHeldScroll(mainRef, pageRef);
  const { width, track, state } = useFrameState();
  const [shownState, setShownState] = useState(state);
  const [toggled, setToggled] = useState(false);
  if (shownState !== state) {
    setShownState(state);
    setToggled(true);
  }
  return (
    <div
      data-app-surface=""
      data-sidebar-state={state}
      data-sidebar-track={track}
      data-sidebar-toggled={toggled || undefined}
      className={FRAME}
      style={{ '--spacing-sidebar': width, '--spacing-sidebar-compact': width }}
      aria-busy={shellState === 'loading' || undefined}
    >
      <a href="#main" className="skip-link">
        Skip to main content
      </a>
      <aside
        id={sidebarId}
        aria-label="Sidebar"
        className={SIDEBAR_COLUMN}
        inert={shellState !== 'live'}
      >
        {sidebar}
        {shellState === 'live' && track === 'expanded' ? (
          <SidebarResizeHandle sidebarId={sidebarId} />
        ) : null}
      </aside>
      <main ref={mainRef} id="main" tabIndex={-1} data-main-column="" className={PANEL}>
        <div ref={pageRef} className={PAGE}>
          {children}
        </div>
      </main>
    </div>
  );
}

export function NavMenuButton({
  expanded,
  onOpen,
}: Readonly<{ expanded: boolean; onOpen: () => void }>) {
  return (
    <IconButton
      icon={Menu}
      label="Open navigation"
      aria-haspopup="dialog"
      aria-expanded={expanded}
      onClick={onOpen}
      box="rail-hidden-fixed"
    />
  );
}

export function NavDrawer({
  open,
  onOpenChange,
  children,
}: Readonly<{ open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }>) {
  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      side="left"
      title="Navigation"
      hideHeader
      body="dock"
      closeLabel="Close navigation"
    >
      <div data-nav-drawer="" className="bg-ground flex min-h-0 flex-1 flex-col">
        {children}
      </div>
    </Drawer>
  );
}
