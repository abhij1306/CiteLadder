import { Link, useLocation } from 'react-router-dom';
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';

import { SidebarIdentButton } from '@/components/ui/sidebar';
import { SidebarTextTooltip } from '@/components/ui/sidebar-tooltip';
import {
  Menu,
  MenuContent,
  MenuLabel,
  MenuLead,
  MenuLinkItem,
  MenuSeparator,
  MenuIconTrigger,
  MenuTrigger,
} from '@/components/ui/menu';
import { AppearanceMenu } from '@/components/ui/appearance-menu';
import { useSession } from '@/lib/auth/session-guard';
import { scopedNavigationDestination } from '@/lib/navigation/project-destination';
import { useUrlSearch } from '@/lib/navigation/url-params';
import { useProjectContext } from '@/lib/project/project-context';
import { Avatar } from '@/components/ui/avatar';
import { emailDisplayName } from '@/lib/utils';

import { ACCOUNT_MENU_ITEMS, isAccountCurrent, isNavItemActive } from './nav-items';

type UserMenuState = {
  email: string;
  activePresenter: UserMenuPresenter | null;
  setOpen: (presenter: UserMenuPresenter, open: boolean) => void;
};

type UserMenuPresenter = 'sidebar' | 'drawer' | 'compact';

const UserMenuContext = createContext<UserMenuState | null>(null);

function useUserMenu() {
  const state = useContext(UserMenuContext);
  if (!state) throw new Error('UserMenuTrigger must render inside UserMenuController.');
  return state;
}

function UserMenuContent({
  presenter,
  currentHref,
}: Readonly<{ presenter: UserMenuPresenter; currentHref?: string }>) {
  const { email } = useUserMenu();
  const { activeProjectId, activeWorkspaceId } = useProjectContext();
  const sidebar = presenter !== 'compact';
  return (
    <MenuContent align={sidebar ? 'start' : 'end'} side={sidebar ? 'top' : 'bottom'}>
      <MenuLabel>{email}</MenuLabel>
      <MenuSeparator />
      {ACCOUNT_MENU_ITEMS.map(({ label, href, icon: Glyph, scope }) => (
        <MenuLinkItem key={href}>
          <Link
            to={scopedNavigationDestination({
              href,
              scope,
              projectId: activeProjectId,
              workspaceId: activeWorkspaceId,
            })}
            aria-current={href === currentHref ? 'page' : undefined}
          >
            <MenuLead>
              <Glyph aria-hidden />
            </MenuLead>
            <span>{label}</span>
          </Link>
        </MenuLinkItem>
      ))}
      <MenuSeparator />
      <AppearanceMenu />
    </MenuContent>
  );
}

export function UserMenuTrigger({ presenter }: Readonly<{ presenter: UserMenuPresenter }>) {
  const { activePresenter, email, setOpen } = useUserMenu();
  const { activeWorkspace } = useProjectContext();
  const { pathname } = useLocation();
  const searchParams = useUrlSearch();
  const currentHref = ACCOUNT_MENU_ITEMS.filter((item) =>
    isNavItemActive(pathname, searchParams, item),
  ).sort((a, b) => b.href.length - a.href.length)[0]?.href;
  const open = activePresenter === presenter;
  const label = `Account menu for ${email}`;
  return (
    <Menu open={open} onOpenChange={(next) => setOpen(presenter, next)}>
      {presenter === 'compact' ? (
        <MenuIconTrigger aria-label={label}>
          <Avatar name={email} />
        </MenuIconTrigger>
      ) : (
        <SidebarTextTooltip inRail="only">
          <MenuTrigger asChild>
            <SidebarIdentButton
              aria-label={label}
              title={emailDisplayName(email)}
              meta={activeWorkspace?.name}
              current={isAccountCurrent(pathname, searchParams)}
              lead={<Avatar name={email} tone="self" />}
            />
          </MenuTrigger>
        </SidebarTextTooltip>
      )}
      <UserMenuContent presenter={presenter} currentHref={currentHref} />
    </Menu>
  );
}

export function UserMenuController({ children }: Readonly<{ children: ReactNode }>) {
  const { user } = useSession();
  const [activePresenter, setActivePresenter] = useState<UserMenuPresenter | null>(null);
  const setOpen = useCallback(
    (presenter: UserMenuPresenter, open: boolean) => setActivePresenter(open ? presenter : null),
    [],
  );

  const value = useMemo<UserMenuState>(
    () => ({ email: user.email, activePresenter, setOpen }),
    [user.email, activePresenter, setOpen],
  );

  return <UserMenuContext.Provider value={value}>{children}</UserMenuContext.Provider>;
}
