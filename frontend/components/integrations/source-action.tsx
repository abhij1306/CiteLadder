import { useStartConnect } from '@/components/integrations/data-source-setup';
import {
  SOURCE_STEP_LABELS,
  useSourceRead,
  type SourceStep,
} from '@/components/integrations/data-sources';
import {
  ChooseProperty,
  ReconnectButton,
  type ClaimAutoOpen,
} from '@/components/integrations/source-buttons';
import { PROVIDER_META } from '@/components/settings/grant-model';
import { ConnectButton } from '@/components/settings/integration-row-parts';
import { Absence } from '@/components/ui/absence';
import { SkeletonBlock } from '@/components/ui/skeleton-block';
import { Text } from '@/components/ui/typography';
import type { IntegrationProvider } from '@/lib/api/integrations';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { useWorkspaceCapability } from '@/lib/project/project-context';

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

export function SourceAction({
  provider,
  claimAutoOpen,
}: Readonly<{ provider: IntegrationProvider }> & Auto) {
  const { workspaceId, projectId } = useProjectScope();
  const read = useSourceRead(workspaceId, projectId, provider);
  const canManage = useWorkspaceCapability('manage_credentials');
  if (read.kind === 'loading' || read.kind === 'failed' || read.kind === 'ready')
    return <SourceAbsence kind={read.kind} />;
  if (!canManage) return <Absence label={SOURCE_STEP_LABELS[read.kind]} />;
  return <SourceStepAction provider={provider} step={read} claimAutoOpen={claimAutoOpen} />;
}

export function SourceStateLabel({ provider }: Readonly<{ provider: IntegrationProvider }>) {
  const { workspaceId, projectId } = useProjectScope();
  const { kind } = useSourceRead(workspaceId, projectId, provider);
  if (kind === 'loading' || kind === 'failed' || kind === 'ready')
    return <SourceAbsence kind={kind} />;
  return <Text variant="description">{SOURCE_STEP_LABELS[kind]}</Text>;
}

function SourceAbsence({ kind }: Readonly<{ kind: 'loading' | 'failed' | 'ready' }>) {
  if (kind === 'loading') return <SkeletonBlock width="1/2" />;
  return <Absence state={kind === 'failed' ? 'unavailable' : 'not_measured'} />;
}
