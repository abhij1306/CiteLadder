import { useCallback, useEffect, useRef } from 'react';

import { FAMILY_META, GRANT_FAMILY } from '@/components/settings/grant-model';
import { usePropertyPicker } from '@/components/settings/property-picker';
import { Button } from '@/components/ui/button';
import type { AnalyticsConnection, IntegrationProvider } from '@/lib/api/integrations';

export type ClaimAutoOpen = () => boolean;

export function useAutoOpenOnce(): ClaimAutoOpen {
  const claimed = useRef(false);
  return useCallback(() => {
    if (claimed.current) return false;
    claimed.current = true;
    return true;
  }, []);
}

export function ChoosePropertyButton({
  picker,
  disabled,
}: Readonly<{ picker: ReturnType<typeof usePropertyPicker>; disabled: boolean }>) {
  return (
    <Button variant="secondary" onClick={picker.open} disabled={disabled} aria-label={picker.label}>
      Choose property
    </Button>
  );
}

export function ChooseProperty({
  connection,
  claimAutoOpen,
}: Readonly<{ connection: AnalyticsConnection; claimAutoOpen?: ClaimAutoOpen }>) {
  const picker = usePropertyPicker(connection);
  const checked = useRef(false);
  useEffect(() => {
    if (!claimAutoOpen || checked.current || !picker.allowed) return;
    checked.current = true;
    if (claimAutoOpen()) picker.open();
  }, [claimAutoOpen, picker]);
  if (!picker.allowed) return null;
  return (
    <>
      <ChoosePropertyButton picker={picker} disabled={picker.pending} />
      {picker.dialog}
    </>
  );
}

export function ReconnectButton({
  provider,
  onReconnect,
}: Readonly<{ provider: IntegrationProvider; onReconnect: () => void }>) {
  return (
    <Button
      variant="secondary"
      onClick={onReconnect}
      aria-label={`Reconnect ${FAMILY_META[GRANT_FAMILY[provider]].title}`}
    >
      Reconnect
    </Button>
  );
}
