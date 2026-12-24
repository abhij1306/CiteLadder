import { useMutation } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { useState } from 'react';

import { ConfirmDialog } from '@/components/ui/dialog';
import { IntegrationSettings } from '@/components/settings/integration-settings';
import { McpConnections } from '@/components/settings/mcp-connections';
import { AgentConnectors } from '@/components/settings/agent-connectors';
import { ApiKeys } from '@/components/settings/api-keys';
import { ProviderSettings } from '@/components/settings/provider-settings';
import { TimeZoneSetting } from '@/components/settings/time-zone-setting';
import { AlertSettingsPanel } from '@/components/settings/alert-settings';
import { TabPanel, TabRail, TabsRoot } from '@/components/ui/tabs';
import { SettingsPage } from '@/components/templates/settings-page';
import { projectMutations } from '@/lib/api/projects';
import { useProjectContext, useWorkspaceCapability } from '@/lib/project/project-context';
import { workspaceDestination } from '@/lib/navigation/project-destination';
import { useSelectProject } from '@/lib/navigation/project-switch';
import { SETTINGS_TABS, type SettingsTab } from '@/lib/settings/tabs';
import { stringUrlCodec, useUrlState } from '@/lib/navigation/url-state';
import { SettingRow, SettingRows, SettingsGroup, RowAction } from '@/components/ui/setting-row';
import { Notice } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';
import { SectionStack } from '@/components/ui/section';

/** The API keys tab shows only when the user may manage credentials. */
function visibleTabs(hasWorkspace: boolean, managesCredentials: boolean) {
  return SETTINGS_TABS.filter(
    (tab) =>
      tab.value === 'general' || (hasWorkspace && (tab.value !== 'api-keys' || managesCredentials)),
  );
}

const SETTINGS_TAB_CODEC = stringUrlCodec<SettingsTab>(
  SETTINGS_TABS.map((tab) => tab.value),
  'general',
);

function ProjectDeletionControls() {
  const router = useNavigate();
  const { activeProject, activeWorkspaceId } = useProjectContext();
  const selectProject = useSelectProject();
  const mayDelete = useWorkspaceCapability('delete_projects');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const deleteMutation = useMutation(projectMutations.remove(activeWorkspaceId));
  const deleteProject = (projectId: string) =>
    deleteMutation.mutate(projectId, {
      onSuccess: (remaining, deletedId) => {
        const next = remaining.find((project) => project.id !== deletedId) ?? null;
        if (next) {
          selectProject(next.id, { replace: true });
          setConfirmOpen(false);
        } else {
          router(
            activeWorkspaceId
              ? workspaceDestination('/onboarding', null, activeWorkspaceId)
              : '/onboarding',
            { replace: true },
          );
        }
      },
    });

  // Only a role that may delete (Owner/Admin) sees the control.
  if (!mayDelete) return null;
  return (
    <>
      <SettingsGroup title="Delete project">
        {activeProject ? (
          <SettingRows>
            <SettingRow
              label={activeProject.name}
              action={
                <RowAction
                  kind="delete"
                  label="Delete project"
                  onClick={() => setConfirmOpen(true)}
                  disabled={deleteMutation.isPending}
                />
              }
            />
          </SettingRows>
        ) : (
          <StateBlock kind="empty" inline message="No project is selected." />
        )}
      </SettingsGroup>
      <ConfirmDialog
        request={
          confirmOpen && activeProject
            ? {
                question: `Delete ${activeProject.name}`,
                body: 'Deletes its prompts, topics, audits, visibility history and generated content. Cannot be undone.',
                confirmLabel: 'Delete project',
                destructive: true,
                onConfirm: () => deleteProject(activeProject.id),
              }
            : null
        }
        pending={deleteMutation.isPending}
        onCancel={() => {
          deleteMutation.reset();
          setConfirmOpen(false);
        }}
      >
        <Notice kind="mutation" error={deleteMutation.error} act="delete the project" />
      </ConfirmDialog>
    </>
  );
}

/**
 * SettingsScreen — tabbed settings (General / Providers / Integrations / MCP
 * connections / API keys), following the WAI-ARIA tabs idiom used by the
 * Visibility workspace (roving tabindex, Arrow/Home/End navigation,
 * `aria-selected`, labelled panels).
 *
 * - **General**: display timezone and deleting the active project.
 * - **Providers**: the BYOK answer-engine configuration, rendered by
 *   `ProviderSettings`.
 * - **Integrations**: first-party data connections (GSC/GA4 on one shared
 *   Google OAuth grant, Bing on a Microsoft grant), rendered by
 *   `IntegrationSettings`. `?tab=integrations` is the OAuth-callback landing
 *   surface (contract C2).
 */
export function SettingsScreen() {
  // Deep-linkable initial tab (`/settings?tab=providers` from the onboarding
  // card); invalid/absent values fall back to General.
  const [requestedTab, setActiveTab] = useUrlState('tab', SETTINGS_TAB_CODEC);
  const { activeWorkspace } = useProjectContext();
  const managesCredentials = useWorkspaceCapability('manage_credentials');
  const tabs = visibleTabs(activeWorkspace !== null, managesCredentials);
  // `?tab=` is deep-linkable, so someone can arrive asking for a tab that is
  // not offered. Fall back to General rather than selecting
  // a tab that no longer exists, which would leave no panel visible at all.
  const activeTab = tabs.some((tab) => tab.value === requestedTab) ? requestedTab : 'general';

  return (
    <TabsRoot value={activeTab} onValueChange={setActiveTab} orientation="vertical">
      <SettingsPage
        rail={{
          nav: <TabRail items={tabs} ariaLabel="Settings sections" />,
          section: 'reading',
        }}
      >
        <TabPanel value="general" forceMount>
          <SectionStack>
            <TimeZoneSetting />
            <ProjectDeletionControls />
          </SectionStack>
        </TabPanel>

        <TabPanel value="alerts">
          <AlertSettingsPanel />
        </TabPanel>

        <TabPanel value="providers" forceMount>
          <ProviderSettings />
        </TabPanel>

        <TabPanel value="integrations">
          <SectionStack>
            <IntegrationSettings />
          </SectionStack>
        </TabPanel>
        <TabPanel value="connectors">
          <SectionStack>
            <AgentConnectors />
          </SectionStack>
        </TabPanel>
        <TabPanel value="connections">
          <SectionStack>
            <McpConnections />
          </SectionStack>
        </TabPanel>
        <TabPanel value="api-keys">
          <ApiKeys />
        </TabPanel>
      </SettingsPage>
    </TabsRoot>
  );
}
