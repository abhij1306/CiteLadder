import { act, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';

import { TooltipProvider } from '@/components/ui/tooltip';

const WORKSPACE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

vi.mock('@/lib/auth/session-guard', () => ({
  useSession: () => ({
    user: {
      id: '00000000-0000-4000-8000-000000000001',
      email: 'local@citeladder.local',
      role: 'admin',
      is_active: true,
      created_at: '2026-01-03T00:00:00Z',
      updated_at: '2026-07-14T09:22:00Z',
    },
  }),
}));

import { ProjectSelectionProvider } from '@/lib/project/project-scope';
import { testProjectSelection } from '@/test/render';

import { UserMenuController, UserMenuTrigger } from './user-menu';

function renderMenu(presenters: readonly ('sidebar' | 'compact')[], path = '/visibility') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <TooltipProvider>
        <ProjectSelectionProvider value={testProjectSelection()}>
          <UserMenuController>
            <>
              {presenters.map((presenter) => (
                <UserMenuTrigger key={presenter} presenter={presenter} />
              ))}
            </>
          </UserMenuController>
        </ProjectSelectionProvider>
      </TooltipProvider>
    </MemoryRouter>,
  );
}

describe('UserMenu', () => {
  afterEach(() => {
    window.localStorage.clear();
    document.cookie = 'citeladder_color_theme=; Max-Age=0; Path=/';
    document.cookie = 'citeladder_theme=; Max-Age=0; Path=/';
    delete document.documentElement.dataset.colorTheme;
    delete document.documentElement.dataset.theme;
  });

  it.each([
    ['/settings', 'page'],
    ['/settings?tab=connections', 'page'],
    ['/settings?tab=integrations', null],
    ['/visibility', null],
  ])('marks the account button as the location on %s', (path, current) => {
    renderMenu(['sidebar'], path);
    const account = screen.getByRole('button', { name: /local@citeladder\.local/i });
    if (current) expect(account).toHaveAttribute('aria-current', current);
    else expect(account).not.toHaveAttribute('aria-current');
  });

  it('links to Settings and to MCP connections, in that order', async () => {
    const user = userEvent.setup();
    renderMenu(['sidebar']);

    await user.click(screen.getByRole('button', { name: /local@citeladder\.local/i }));

    const items = within(await screen.findByRole('menu')).getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'Settings',
      'MCP connections',
      'Appearance',
    ]);
    // asChild renders the menuitem as the Link anchor itself.
    expect(items[0]).toHaveAttribute('href', `/settings?workspace=${WORKSPACE}`);
    expect(items[1]).toHaveAttribute('href', `/settings?tab=connections&workspace=${WORKSPACE}`);
  });

  it('switches mode and color theme from the Appearance submenu and closes the menu on each choice', async () => {
    const user = userEvent.setup();
    renderMenu(['sidebar']);

    const account = screen.getByRole('button', { name: /local@citeladder\.local/i });
    await user.click(account);
    const open = async (name: string | RegExp) => {
      act(() => screen.getByRole('menuitem', { name }).focus());
      await user.keyboard('{ArrowRight}');
    };
    const choose = async (name: string) => {
      const item = await screen.findByRole('menuitemradio', { name });
      act(() => item.focus());
      await user.keyboard('{Enter}');
      return item;
    };

    await screen.findByRole('menuitem', { name: 'Appearance' });
    await open('Appearance');
    await screen.findByRole('menuitem', { name: 'Color theme: Default' });
    await open('Color theme: Default');
    act(() => screen.getByRole('menuitemradio', { name: 'Dracula' }).focus());
    expect(document.documentElement).toHaveAttribute('data-color-theme', 'dracula');
    await choose('Catppuccin');

    await vi.waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(document.documentElement).toHaveAttribute('data-color-theme', 'catppuccin');
    expect(document.cookie).toContain('citeladder_color_theme=catppuccin');

    await user.click(account);
    await screen.findByRole('menuitem', { name: 'Appearance' });
    await open('Appearance');
    await open(/^Mode: /);
    await choose('Dark');
    await vi.waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
    expect(document.documentElement).toHaveAttribute('data-color-theme', 'catppuccin');
  });

  it('restores focus to the trigger that opened the menu', async () => {
    const user = userEvent.setup();
    renderMenu(['sidebar', 'compact']);

    const triggers = screen.getAllByRole('button', { name: /account menu/i });
    expect(triggers).toHaveLength(2);
    const compactTrigger = triggers[1]!;
    await user.click(compactTrigger);
    expect(await screen.findByRole('menu')).toBeVisible();
    await user.keyboard('{Escape}');
    await vi.waitFor(() => expect(compactTrigger).toHaveFocus());
  });
});
