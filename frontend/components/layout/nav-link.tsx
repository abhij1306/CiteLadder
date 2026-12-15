import { lazy, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';

import { LazyIsland } from '@/components/ui/lazy-island';
import { SidebarNavRowContent, SidebarRowFace } from '@/components/ui/sidebar';
import { SidebarRowTooltip } from '@/components/ui/sidebar-tooltip';
import { NAV_HOVER_INTENT_MS } from '@/lib/config/operational';

import type { NavItem } from './nav-items';

const OpenActionCount = lazy(() =>
  import('./open-action-count').then(({ OpenActionCount }) => ({ default: OpenActionCount })),
);

export function NavLink({
  item,
  active,
  onIntent,
}: Readonly<{
  item: NavItem;
  active: boolean;
  onIntent: (href: string) => void;
}>) {
  const hoverTimer = useRef<number | undefined>(undefined);
  const cancelHover = () => window.clearTimeout(hoverTimer.current);
  useEffect(() => cancelHover, []);
  return (
    <SidebarRowTooltip label={item.label}>
      <SidebarRowFace active={active} asChild>
        <Link
          to={item.href}
          onMouseEnter={() => {
            if (active) return;
            cancelHover();
            hoverTimer.current = window.setTimeout(() => onIntent(item.href), NAV_HOVER_INTENT_MS);
          }}
          onMouseLeave={cancelHover}
          onFocus={() => {
            if (!active) onIntent(item.href);
          }}
          aria-current={active ? 'page' : undefined}
        >
          <SidebarNavRowContent
            icon={item.icon}
            label={item.label}
            count={
              item.badge === 'open-actions' ? (
                <LazyIsland failed={null} label="open-action-count" defects="contain">
                  <OpenActionCount />
                </LazyIsland>
              ) : null
            }
          />
        </Link>
      </SidebarRowFace>
    </SidebarRowTooltip>
  );
}
