import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { ClampText } from '@/components/ui/clamp-text';
import type { DataTableColumn } from '@/components/ui/data-table';
import { GlyphMark } from '@/components/ui/engine-mark';
import { Icon, MarkSlot } from '@/components/ui/icon';
import { Inline, Stack } from '@/components/ui/layout';
import { TableCell, TableTime } from '@/components/ui/table';
import type { StatusTextTone } from '@/components/ui/text-role';
import type { IntegrationConnection } from '@/lib/api/integrations';
import type { GrantFamily } from '@/components/settings/grant-model';
import { AlertTriangle, Plug, Unplug, type IconGlyph } from '@/lib/icons';

const LOOK = {
  connected: { icon: Plug, tone: undefined },
  warning: { icon: AlertTriangle, tone: 'warning' },
  negative: { icon: Unplug, tone: 'negative' },
  off: { icon: Unplug, tone: undefined },
} as const satisfies Record<string, { icon: IconGlyph; tone: StatusTextTone | undefined }>;

export const FAMILY_ICON: Record<GrantFamily, ReactNode> = {
  google: <GlyphMark glyph="google" />,
  microsoft: <GlyphMark glyph="bing" />,
};

type GrantStatus = IntegrationConnection['grant_status'];

const GRANT_STATE: Record<GrantStatus, { label: string; look: keyof typeof LOOK }> = {
  connected: { label: 'Connected', look: 'connected' },
  needs_reauth: { label: 'Reconnect needed', look: 'warning' },
  pending_revocation: { label: 'Disconnecting', look: 'warning' },
  error: { label: 'Error', look: 'negative' },
  revoked: { label: 'Disconnected', look: 'off' },
};

export function ConnectionState({
  look,
  children,
}: Readonly<{ look: keyof typeof LOOK; children: ReactNode }>) {
  const { icon, tone } = LOOK[look];
  return (
    <>
      <Icon icon={icon} tone={tone ?? 'ink-2'} />
      <ClampText tone={tone}>{children}</ClampText>
    </>
  );
}

export function GrantState({ status }: Readonly<{ status: GrantStatus }>) {
  const { label, look } = GRANT_STATE[status];
  return <ConnectionState look={look}>{label}</ConnectionState>;
}

export const CONNECTED_COLUMNS: readonly DataTableColumn[] = [
  { key: 'integration', label: 'Integration', kind: 'identity' },
  { key: 'status', label: 'Status', kind: 'status', width: 'name' },
  { key: 'synced', label: 'Last synced', kind: 'date', width: 'stamp', priority: 'low' },
  { key: 'actions', label: 'Actions', kind: 'actions', width: 'button', hideLabel: true },
];

export const AVAILABLE_COLUMNS: readonly DataTableColumn[] = [
  { key: 'integration', label: 'Integration', kind: 'identity' },
  { key: 'actions', label: 'Actions', kind: 'actions', width: 'button', hideLabel: true },
];

export function NameCell({
  icon,
  name,
  detail,
  note,
}: Readonly<{ icon: ReactNode; name: ReactNode; detail?: string; note?: ReactNode }>) {
  return (
    <TableCell>
      <Stack as="span" gap="tight" box="shrink">
        <Inline>
          <MarkSlot>{icon}</MarkSlot>
          <ClampText lines={1}>{name}</ClampText>
          {detail ? <ClampText text="caption">{detail}</ClampText> : null}
        </Inline>
        {note}
      </Stack>
    </TableCell>
  );
}

export function StatusCell({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <TableCell>
      <Inline as="span" wrap={false}>
        {children}
      </Inline>
    </TableCell>
  );
}

export function SyncedCell({ value }: Readonly<{ value: string | null }>) {
  return (
    <TableCell>
      <TableTime value={value} fallback={<ClampText text="description">Never</ClampText>} />
    </TableCell>
  );
}

export function ConnectButton({
  name,
  act = 'Connect',
  onConnect,
}: Readonly<{ name: string; act?: 'Connect' | 'Reconnect'; onConnect: () => void }>) {
  return (
    <Button variant="secondary" onClick={onConnect} aria-label={`${act} ${name}`}>
      <Icon icon={Plug} />
      {act}
    </Button>
  );
}
