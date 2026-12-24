import type { ReactNode } from 'react';
import { useLocation } from 'react-router-dom';

import { BackfillProgress } from '@/components/settings/backfill-progress';
import {
  FAMILY_META,
  GRANT_FAMILY,
  PROVIDER_META,
  connectLabel,
  consentProvider,
  isIntegrationProvider,
  joinProviderLabels,
  type GrantFamily,
} from '@/components/settings/grant-model';
import { Button } from '@/components/ui/button';
import { ClampText } from '@/components/ui/clamp-text';
import { Icon, LineMark } from '@/components/ui/icon';
import { FAMILY_ICON } from '@/components/settings/integration-row-parts';
import { Inline, Stack } from '@/components/ui/layout';
import { Text } from '@/components/ui/typography';
import {
  integrationsApi,
  refreshImportedReads,
  type IntegrationProvider,
} from '@/lib/api/integrations';
import { Plug, type IconGlyph } from '@/lib/icons';
import { hardNavigate } from '@/lib/navigation/hard-navigate';
import { projectDestination } from '@/lib/navigation/project-destination';
import { useUrlSearch } from '@/lib/navigation/url-params';
import { useOAuthReturn } from '@/lib/integrations/use-oauth-return';
import { useProjectContext, useWorkspaceCapability } from '@/lib/project/project-context';

import {
  CONNECT_ADMIN_ONLY,
  ConnectProviderButton,
} from '@/components/settings/connect-provider-button';
import { ConnectButton } from '@/components/settings/integration-row-parts';
import {
  ChooseProperty,
  ReconnectButton,
  useAutoOpenOnce,
  type ClaimAutoOpen,
} from './source-buttons';

import { StaleNotice } from '@/components/ui/retained-read';
import {
  oauthErrorMessage,
  SOURCE_STEP_LABELS,
  useDataSources,
  type SourceStep,
} from './data-sources';
import { Notice } from '@/components/ui/notice';
import { Section, SectionBleed, SectionHeader, SectionTitle } from '@/components/ui/section';
import { StateBlock } from '@/components/ui/state-block';

export function useSourceOAuthReturn() {
  const result = useOAuthReturn(refreshImportedReads);
  const connected = isIntegrationProvider(result.connected) ? GRANT_FAMILY[result.connected] : null;
  return { connected, error: result.error };
}

export function SourceOAuthNotice({
  oauth,
}: Readonly<{ oauth: ReturnType<typeof useSourceOAuthReturn> }>) {
  if (oauth.error) return <Notice tone="negative">{oauthErrorMessage(oauth.error)}</Notice>;
  if (oauth.connected)
    return <Notice tone="positive">{FAMILY_META[oauth.connected].title} connected.</Notice>;
  return null;
}

type FamilyProviders = [IntegrationProvider, ...IntegrationProvider[]];
type StartConnect = (provider: IntegrationProvider) => void;

type Row =
  | { kind: 'connect'; family: GrantFamily; providers: FamilyProviders }
  | {
      kind: 'source';
      provider: IntegrationProvider;
      step: Exclude<SourceStep, { kind: 'connect' }>;
    };

function setupRows(
  providers: readonly IntegrationProvider[],
  steps: ReadonlyMap<IntegrationProvider, SourceStep>,
): Row[] {
  const rows: Row[] = [];
  for (const provider of providers) {
    const step = steps.get(provider) ?? { kind: 'connect' };
    if (step.kind !== 'connect') {
      rows.push({ kind: 'source', provider, step });
      continue;
    }
    const family = GRANT_FAMILY[provider];
    const existing = rows.find(
      (row): row is Extract<Row, { kind: 'connect' }> =>
        row.kind === 'connect' && consentProvider(row.providers[0]) === consentProvider(provider),
    );
    if (existing) existing.providers.push(provider);
    else rows.push({ kind: 'connect', family, providers: [provider] });
  }
  return rows;
}

function RowFrame({
  family,
  title,
  status,
  action,
  children,
}: Readonly<{
  family: GrantFamily;
  title: string;
  status: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}>) {
  return (
    <Stack as="li" gap="compact">
      <Inline gap="compact" stackBelowDesktop>
        <Inline gap="compact" align="start" box="fill">
          <LineMark>{FAMILY_ICON[family]}</LineMark>
          <div className="min-w-0">
            <Text as="div" variant="body" wrap="truncate">
              {title}
            </Text>
            <Text as="div" variant="caption">
              {status}
            </Text>
          </div>
        </Inline>
        {action ? (
          <Inline wrap box="fixed-full">
            {action}
          </Inline>
        ) : null}
      </Inline>
      {children}
    </Stack>
  );
}

function setupTitle(
  required: readonly IntegrationProvider[],
  steps: ReadonlyMap<IntegrationProvider, SourceStep>,
  connectTitle: string,
): string {
  const pending = required.map((provider) => ({
    provider,
    step: steps.get(provider) ?? { kind: 'connect' as const },
  }));
  if (pending.some(({ step }) => step.kind === 'connect')) return connectTitle;
  const reconnect = pending.find(({ step }) => step.kind === 'reconnect');
  if (reconnect) return `Reconnect ${FAMILY_META[GRANT_FAMILY[reconnect.provider]].title}`;
  const choose = pending.find(({ step }) => step.kind === 'choose');
  if (choose) return `Choose the ${PROVIDER_META[choose.provider].noun}`;
  return 'Data sources';
}

function ConnectRow({
  family,
  providers,
  required,
  canManage,
  startConnect,
}: Readonly<{
  family: GrantFamily;
  providers: FamilyProviders;
  required: boolean;
  canManage: boolean;
  startConnect: StartConnect;
}>) {
  return (
    <RowFrame
      family={family}
      title={joinProviderLabels(providers)}
      status={required ? SOURCE_STEP_LABELS.connect : 'Optional'}
      action={
        canManage ? (
          <ConnectButton
            name={
              connectLabel(providers[0])
                ? PROVIDER_META[providers[0]].console
                : FAMILY_META[family].title
            }
            onConnect={() => startConnect(providers[0])}
          />
        ) : (
          <Text variant="caption">{CONNECT_ADMIN_ONLY}</Text>
        )
      }
    />
  );
}

function SourceRow({
  provider,
  step,
  canManage,
  claimAutoOpen,
  startConnect,
}: Readonly<{
  provider: IntegrationProvider;
  step: Exclude<SourceStep, { kind: 'connect' }>;
  canManage: boolean;
  claimAutoOpen?: ClaimAutoOpen;
  startConnect: StartConnect;
}>) {
  const source = PROVIDER_META[provider];
  const family = GRANT_FAMILY[provider];
  const familyName = FAMILY_META[family].title;
  if (step.kind === 'reconnect')
    return (
      <RowFrame
        family={family}
        title={source.label}
        status={`${familyName} needs your consent again. Imported data is kept.`}
        action={
          canManage ? (
            <ReconnectButton provider={provider} onReconnect={() => startConnect(provider)} />
          ) : null
        }
      />
    );
  if (step.kind === 'ready')
    return (
      <RowFrame
        family={family}
        title={source.label}
        status={
          <Inline as="span" gap="meta">
            {step.connection.provider === 'ga4' ||
            step.connection.provider === 'merchant_center' ? (
              <Text variant="caption" numeric>
                {step.mapping.property_ref}
              </Text>
            ) : (
              <ClampText>{step.mapping.property_ref}</ClampText>
            )}
            <BackfillProgress
              workspaceId={step.connection.workspace_id}
              connectionId={step.connection.id}
            />
          </Inline>
        }
      />
    );
  const status = SOURCE_STEP_LABELS.choose;
  if (!canManage)
    return (
      <RowFrame family={family} title={source.label} status={status}>
        <Text as="p" variant="caption">
          {CONNECT_ADMIN_ONLY}
        </Text>
      </RowFrame>
    );
  return (
    <RowFrame
      family={family}
      title={source.label}
      status={status}
      action={<ChooseProperty connection={step.connection} claimAutoOpen={claimAutoOpen} />}
    />
  );
}

function unconnectedFamilies({
  sources,
  oauth,
  rows,
}: Readonly<{
  sources: ReturnType<typeof useDataSources>;
  oauth: ReturnType<typeof useSourceOAuthReturn>;
  rows: readonly Row[];
}>): IntegrationProvider[] | null {
  if (sources.error || oauth.error || oauth.connected) return null;
  const leads: IntegrationProvider[] = [];
  for (const row of rows) {
    if (row.kind !== 'connect') return null;
    leads.push(row.providers[0]);
  }
  return leads;
}

function StaleSources({ sources }: Readonly<{ sources: ReturnType<typeof useDataSources> }>) {
  return sources.stale && <StaleNotice read={sources.stale} subject="your data sources" />;
}

function UnconnectedState({
  heading,
  icon,
  connect,
  families,
  canManage,
  startConnect,
}: Readonly<{
  heading: string;
  icon?: IconGlyph;
  connect?: string;
  families: readonly IntegrationProvider[];
  canManage: boolean;
  startConnect: StartConnect;
}>) {
  const [lead, ...rest] = families;
  const action =
    canManage && lead ? (
      <>
        <ConnectProviderButton
          family={GRANT_FAMILY[lead]}
          label={connect ?? connectLabel(lead)}
          onConnect={() => startConnect(lead)}
        />
        {rest.slice(0, 1).map((provider) => (
          <Button key={provider} variant="quiet" onClick={() => startConnect(provider)}>
            <Icon icon={Plug} />
            {connectLabel(provider) ?? `Connect ${FAMILY_META[GRANT_FAMILY[provider]].title}`}
          </Button>
        ))}
      </>
    ) : (
      <Text variant="caption">{CONNECT_ADMIN_ONLY}</Text>
    );
  return <StateBlock kind="empty" icon={icon} heading={heading} action={action} />;
}

export function useStartConnect(): StartConnect | null {
  const { activeProject, activeWorkspaceId } = useProjectContext();
  const location = useLocation();
  const params = useUrlSearch();
  if (!activeProject || !activeWorkspaceId) return null;
  return (provider) =>
    hardNavigate(
      integrationsApi.oauthStartUrl(
        consentProvider(provider),
        activeWorkspaceId,
        projectDestination(location.pathname, params, activeProject.id),
      ),
    );
}

export function DataSourceSetup({
  required,
  optional = [],
  title,
  whenReady = null,
  unconnected,
}: Readonly<{
  required: readonly IntegrationProvider[];
  optional?: readonly IntegrationProvider[];
  title: string;
  whenReady?: ReactNode;
  unconnected?: Readonly<{ heading: string; icon?: IconGlyph; connect?: string }>;
}>) {
  const { activeProject, activeWorkspaceId } = useProjectContext();
  const canManage = useWorkspaceCapability('manage_credentials');
  const startConnect = useStartConnect();
  const providers = [...required, ...optional];
  const sources = useDataSources(activeWorkspaceId, activeProject?.id ?? null, providers);
  const oauth = useSourceOAuthReturn();
  const claimAutoOpen = useAutoOpenOnce();

  if (!activeProject || !activeWorkspaceId || !startConnect || sources.loading) return null;
  const allReady = required.every((provider) => sources.steps.get(provider)?.kind === 'ready');
  if (!sources.error && allReady && !oauth.error) return whenReady;

  const rows = setupRows(providers, sources.steps);
  const families = unconnectedFamilies({ sources, oauth, rows });
  if (unconnected && families)
    return (
      <>
        <StaleSources sources={sources} />
        <UnconnectedState
          {...unconnected}
          families={families}
          canManage={canManage}
          startConnect={startConnect}
        />
      </>
    );
  return (
    <SetupCard
      required={required}
      title={title}
      rows={rows}
      sources={sources}
      oauth={oauth}
      claimAutoOpen={claimAutoOpen}
      canManage={canManage}
      startConnect={startConnect}
    />
  );
}

function SetupCard({
  required,
  title,
  rows,
  sources,
  oauth,
  claimAutoOpen,
  canManage,
  startConnect,
}: Readonly<{
  required: readonly IntegrationProvider[];
  title: string;
  rows: readonly Row[];
  sources: ReturnType<typeof useDataSources>;
  oauth: ReturnType<typeof useSourceOAuthReturn>;
  claimAutoOpen: ClaimAutoOpen;
  canManage: boolean;
  startConnect: StartConnect;
}>) {
  return (
    <Section data-testid="data-source-setup">
      <SectionHeader>
        <SectionTitle>
          {sources.error ? 'Data sources' : setupTitle(required, sources.steps, title)}
        </SectionTitle>
      </SectionHeader>
      <SourceOAuthNotice oauth={oauth} />
      {sources.error ? null : <StaleSources sources={sources} />}
      {sources.error ? (
        <Notice
          kind="read"
          title="Couldn't load your data sources"
          error={sources.error}
          fallback="Couldn't load your data sources. The request failed or timed out."
          onRetry={sources.retry}
        />
      ) : (
        <SectionBleed as="ul" rows>
          {rows.map((row) =>
            row.kind === 'connect' ? (
              <ConnectRow
                key={`connect-${row.providers[0]}`}
                family={row.family}
                providers={row.providers}
                required={row.providers.some((provider) => required.includes(provider))}
                canManage={canManage}
                startConnect={startConnect}
              />
            ) : (
              <SourceRow
                key={row.provider}
                provider={row.provider}
                step={row.step}
                canManage={canManage}
                claimAutoOpen={
                  GRANT_FAMILY[row.provider] === oauth.connected ? claimAutoOpen : undefined
                }
                startConnect={startConnect}
              />
            ),
          )}
        </SectionBleed>
      )}
    </Section>
  );
}
