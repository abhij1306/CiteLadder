import { useStartConnect } from '@/components/integrations/data-source-setup';
import { useSourceStep, type SourceStep } from '@/components/integrations/data-sources';
import {
  ChooseProperty,
  ReconnectButton,
  type ClaimAutoOpen,
} from '@/components/integrations/source-buttons';
import { PROVIDER_META } from '@/components/settings/grant-model';
import { ConnectButton } from '@/components/settings/integration-row-parts';
import type { IntegrationProvider } from '@/lib/api/integrations';
import { useProjectContext, useWorkspaceCapability } from '@/lib/project/project-context';

type Auto = Readonly<{ claimAutoOpen?: ClaimAutoOpen }>;

export function SourceStepAction({
  provider,
  step,
  claimAutoOpen,
}: Readonly<{ provider: IntegrationProvider; step: SourceStep }> & Auto) {
  const canManage = useWorkspaceCapability('manage_credentials');
  const startConnect = useStartConnect();
  if (!canManage || !startConnect) return null;
  switch (step.kind) {
    case 'connect':
      return (
        <ConnectButton
          name={PROVIDER_META[provider].label}
          onConnect={() => startConnect(provider)}
        />
      );
    case 'reconnect':
      return <ReconnectButton provider={provider} onReconnect={() => startConnect(provider)} />;
    case 'choose':
      return <ChooseProperty connection={step.connection} claimAutoOpen={claimAutoOpen} />;
    case 'ready':
      return null;
    default:
      return step satisfies never;
  }
}

function LoadedStepAction({
  workspaceId,
  projectId,
  provider,
  claimAutoOpen,
}: Readonly<{ workspaceId: string; projectId: string; provider: IntegrationProvider }> & Auto) {
  const step = useSourceStep(workspaceId, projectId, provider);
  return step ? (
    <SourceStepAction provider={provider} step={step} claimAutoOpen={claimAutoOpen} />
  ) : null;
}

export function SourceAction({
  provider,
  claimAutoOpen,
}: Readonly<{ provider: IntegrationProvider }> & Auto) {
  const { activeProject } = useProjectContext();
  if (!activeProject) return null;
  return (
    <LoadedStepAction
      workspaceId={activeProject.workspace_id}
      projectId={activeProject.id}
      provider={provider}
      claimAutoOpen={claimAutoOpen}
    />
  );
}
