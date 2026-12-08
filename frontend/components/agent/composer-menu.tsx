import { useQuery } from '@tanstack/react-query';

import { SkillOptions, SkillsSubmenu, type SkillChoice } from '@/components/agent/skill-picker';
import type { ComposerMenuState } from '@/components/agent/use-composer-commands';
import type { ChatConnectors } from '@/components/agent/use-chat-connectors';
import {
  MenuCheckboxItem,
  MenuItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
} from '@/components/ui/menu';
import { PromptActionMenu, PromptMenuLink } from '@/components/ui/prompt-action-menu';
import { actionHandoffHref } from '@/lib/agent/handoff';
import { actionTitle } from '@/lib/agent/action-title';
import { targetKindLabel } from '@/lib/agent/vocabulary';
import { actionsQueries } from '@/lib/api/actions';
import { agentConnectorQueries, agentConnectorsApi } from '@/lib/api/agent-connectors';
import { hardNavigate } from '@/lib/navigation/hard-navigate';
import { AGENT_TOP_ACTIONS } from '@/lib/config/agent';

export function ComposerMenu({
  menu,
  scope,
  skill,
  connectors,
  disabled,
}: Readonly<{
  menu: ComposerMenuState;
  scope: { workspaceId: string; projectId: string };
  skill: SkillChoice;
  connectors?: ChatConnectors;
  disabled: boolean;
}>) {
  return (
    <PromptActionMenu
      label="Add a skill or Action"
      open={menu.open}
      onOpenChange={menu.onOpenChange}
      disabled={disabled}
      onCloseAutoFocus={menu.onCloseAutoFocus}
    >
      {menu.skillsOnly ? (
        <SkillOptions choice={skill} onSelect={menu.onSelect} />
      ) : (
        <>
          <SkillsSubmenu choice={skill} onSelect={menu.onSelect} />
          <ActionsSubmenu scope={scope} />
          {connectors ? (
            <ConnectorsSubmenu workspaceId={scope.workspaceId} connectors={connectors} />
          ) : null}
        </>
      )}
    </PromptActionMenu>
  );
}

function ActionsSubmenu({
  scope,
}: Readonly<{ scope: { workspaceId: string; projectId: string } }>) {
  return (
    <MenuSub>
      <MenuSubTrigger>Actions</MenuSubTrigger>
      <MenuSubContent>
        <TopActions scope={scope} />
        <MenuSeparator />
        <PromptMenuLink href="/actions" label="All Actions" />
      </MenuSubContent>
    </MenuSub>
  );
}

function ConnectorsSubmenu({
  workspaceId,
  connectors,
}: Readonly<{ workspaceId: string; connectors: ChatConnectors }>) {
  const query = useQuery(agentConnectorQueries.list(workspaceId));
  const enabled = (query.data ?? []).filter((connector) => connector.enabled);
  if (query.isSuccess && enabled.length === 0) return null;
  const connect = (id: string) =>
    hardNavigate(
      agentConnectorsApi.connectUrl(
        workspaceId,
        id,
        `${window.location.pathname}${window.location.search}`,
      ),
    );
  return (
    <MenuSub>
      <MenuSubTrigger>Connectors</MenuSubTrigger>
      <MenuSubContent>
        {query.isPending ? <MenuItem disabled>Loading connectors…</MenuItem> : null}
        {query.isError ? <MenuItem disabled>{"Couldn't load connectors"}</MenuItem> : null}
        {enabled.map((connector) =>
          connector.connection.status === 'connected' ? (
            <MenuCheckboxItem
              key={connector.id}
              checked={!connectors.off.includes(connector.id)}
              onCheckedChange={(on) => connectors.toggle(connector.id, on === true)}
              onSelect={(event) => event.preventDefault()}
            >
              {connector.name}
            </MenuCheckboxItem>
          ) : (
            <MenuItem
              key={connector.id}
              value={connector.connection.status === 'needs_reauth' ? 'Reconnect' : 'Connect'}
              onSelect={() => connect(connector.id)}
            >
              {connector.name}
            </MenuItem>
          ),
        )}
        <MenuSeparator />
        <PromptMenuLink href="/settings?tab=connectors" label="Manage connectors" />
      </MenuSubContent>
    </MenuSub>
  );
}

function TopActions({ scope }: Readonly<{ scope: { workspaceId: string; projectId: string } }>) {
  const query = useQuery(actionsQueries.list(scope));
  if (query.isPending) return <MenuItem disabled>Loading Actions…</MenuItem>;
  if (query.isError) return <MenuItem disabled>{"Couldn't load Actions"}</MenuItem>;
  const top = query.data.items.slice(0, AGENT_TOP_ACTIONS);
  if (top.length === 0) return <MenuItem disabled>No open Actions</MenuItem>;
  return top.map((action) => {
    const title = actionTitle(action);
    return (
      <PromptMenuLink
        key={action.id}
        href={actionHandoffHref(action)}
        label={title}
        detail={targetKindLabel(action.target_kind)}
        accessibleName={`Work on ${title}`}
      />
    );
  });
}
