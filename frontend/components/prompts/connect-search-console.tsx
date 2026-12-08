import { useStartConnect } from '@/components/integrations/data-source-setup';
import {
  ConnectProviderButton,
  CONNECT_ADMIN_ONLY,
} from '@/components/settings/connect-provider-button';
import { Text } from '@/components/ui/typography';
import { useWorkspaceCapability } from '@/lib/project/project-context';

export function ConnectSearchConsole() {
  const canManage = useWorkspaceCapability('manage_credentials');
  const startConnect = useStartConnect();
  if (!startConnect) return null;
  if (!canManage) return <Text variant="caption">{CONNECT_ADMIN_ONLY}</Text>;
  return (
    <ConnectProviderButton
      family="google"
      label="Connect Google Search Console"
      onConnect={() => startConnect('gsc')}
    />
  );
}
