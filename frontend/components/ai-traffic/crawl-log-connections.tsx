import { useState, type ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import { aiTrafficMutations } from '@/lib/api/ai-traffic';
import { useProjectContext, useWorkspaceCapability } from '@/lib/project/project-context';
import {
  useCrawlConnections,
  type CrawlConnectionInput,
} from '@/lib/ai-traffic/use-crawl-connections';
import type { crawlSourceSchema } from '@citeladder/contracts/ai-traffic';
import type { z } from 'zod';
import { JoinMark, Joined } from '@/components/ui/joined';
import { Absence } from '@/components/ui/absence';
import { ActionButton } from '@/components/ui/actions';
import { Button, IconButton } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { StateBlock } from '@/components/ui/state-block';
import { ConfirmDialog, Dialog, type ConfirmRequest } from '@/components/ui/dialog';
import { DisplayTime } from '@/components/ui/display-time';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { TableActionsCell, TableCell, TableCellLines, TableRow } from '@/components/ui/table';
import {
  CrawlLogSetup,
  CrawlLogSetupSubmit,
  CrawlLogCredential,
  IssuedToken,
} from './crawl-log-setup';
import { CrawlLogAvailabilityNotice } from './crawl-log-availability';
import {
  collectionPointLabel,
  stallReasonLabel,
  verificationFailureLabel,
  words,
} from '@/lib/ai-traffic/vocabulary';
import { SinkFilterUpdates } from './gcp-pull-setup';
import { CRAWL_LOG_SETUPS } from '@/lib/config/crawl-logs';
import { MoreHorizontal, PlugZap, RotateCcw, Trash2 } from '@/lib/icons';
import { StatusMark } from '@/components/ui/status-mark';
import { Inline } from '@/components/ui/layout';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { formatCount } from '@/lib/format';
import { Section, SectionHeader, SectionTitle } from '@/components/ui/section';

const SOURCE_COLUMNS: readonly DataTableColumn[] = [
  { key: 'source', kind: 'identity', label: 'Source' },
  { key: 'collection', label: 'Collection and sampling', priority: 'low' },
  { key: 'freshness', label: 'Last accepted', width: 'stamp', priority: 'low' },
  { key: 'diagnostics', label: 'Diagnostics', width: 'name' },
  { key: 'manage', label: 'Manage', kind: 'actions', width: 'action' },
];
const setupLabel = (setup: string) =>
  CRAWL_LOG_SETUPS.find((option) => option.value === setup)?.label ?? words(setup);
export function CrawlLogConnections({
  open,
  onOpenChange,
  headerWhenEmpty = true,
}: Readonly<{
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  headerWhenEmpty?: boolean;
}> = {}) {
  const { activeProject } = useProjectContext(),
    canManage = useWorkspaceCapability('manage_credentials');
  if (!activeProject) return null;
  return (
    <Connections
      key={activeProject.workspace_id + activeProject.id}
      projectId={activeProject.id}
      workspaceId={activeProject.workspace_id}
      website={activeProject.website_url}
      canManage={canManage}
      open={open}
      onOpenChange={onOpenChange}
      headerWhenEmpty={headerWhenEmpty}
    />
  );
}
function Connections({
  headerWhenEmpty,
  ...input
}: CrawlConnectionInput & { headerWhenEmpty: boolean }) {
  const model = useCrawlConnections(input);
  const { sources, canManage, open, setOpen, setIssued, mutation } = model;
  const [revoking, setRevoking] = useState<z.infer<typeof crawlSourceSchema> | null>(null);
  const [rotating, setRotating] = useState<z.infer<typeof crawlSourceSchema> | null>(null);
  const showHeader = headerWhenEmpty || Boolean(sources.data?.items.length);
  const { setupAvailable, unavailable } = setupState(sources);
  const connect = unavailable ? undefined : (
    <ActionButton
      action="connectCrawlLogs"
      onClick={() => {
        setIssued(null);
        setOpen(true);
      }}
      disabled={!canManage}
    />
  );
  const body = (
    <>
      {sources.isError ? (
        <StateBlock
          kind="error"
          {...readErrorProps(sources)}
          title="Couldn't load the crawl log sources"
          fallback="The request failed or timed out."
        />
      ) : null}
      {sources.data ? (
        <CrawlLogAvailabilityNotice availability={sources.data.availability} />
      ) : null}
      {sources.data?.items.length ? (
        <SourceDiagnostics
          items={sources.data.items}
          canManage={canManage}
          onRotate={setRotating}
          onRevoke={setRevoking}
          onSetup={(id) => {
            setIssued({ id, token: null, setup: 'gcp_pubsub_pull' });
            setOpen(true);
          }}
        />
      ) : null}
      {sources.data ? (
        <SinkFilterUpdates
          data={sources.data}
          projectId={input.projectId}
          workspaceId={input.workspaceId}
          canManage={canManage}
        />
      ) : null}
      <ConfirmDialog
        pending={mutation.isPending}
        onCancel={() => setRevoking(null)}
        request={revokeRequest(revoking, (id) =>
          model.issueSource({ kind: 'revoke', id }, () => setRevoking(null)),
        )}
      />
      <RotateTokenDialog
        source={rotating}
        projectId={input.projectId}
        workspaceId={input.workspaceId}
        onClose={() => setRotating(null)}
      />
      {mutation.isError && !open ? (
        <Notice kind="mutation" error={mutation.error} act="update the crawl-log source" />
      ) : null}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setIssued(null);
        }}
        title="Connect crawl logs"
        description={setupAvailable ? 'One live source per host. Uploads are backfill.' : undefined}
        width="wide"
        footer={setupAvailable ? <CrawlLogSetupSubmit model={model} /> : undefined}
      >
        <CrawlLogCredential model={model} />
        <SetupAvailability model={model} />
      </Dialog>
    </>
  );
  if (!showHeader) return body;
  return (
    <Section id="crawl-log-connections" aria-label="Crawl log connections" tray>
      <ConnectionsHead empty={sources.data?.items.length === 0} connect={connect} />
      {body}
    </Section>
  );
}

function ConnectionsHead({ empty, connect }: Readonly<{ empty: boolean; connect: ReactNode }>) {
  return (
    <SectionHeader actions={connect}>
      <Inline gap="tight">
        <SectionTitle>Crawl logs</SectionTitle>
        {empty ? <StatusMark>Not connected</StatusMark> : null}
      </Inline>
    </SectionHeader>
  );
}

function revokeRequest(
  source: z.infer<typeof crawlSourceSchema> | null,
  onRevoke: (id: string) => void,
): ConfirmRequest | null {
  if (!source) return null;
  return {
    question: 'Revoke crawl log source',
    body: `Logs for ${source.host} stop being accepted. New batches and uploads for this host are refused.`,
    confirmLabel: 'Revoke source',
    destructive: true,
    onConfirm: () => onRevoke(source.id),
  };
}

function setupState(sources: ReturnType<typeof useCrawlConnections>['sources']) {
  const availability = sources.data?.availability;
  return {
    setupAvailable: !sources.isError && availability === 'available',
    unavailable: availability !== undefined && availability !== 'available',
  };
}
function SetupAvailability({ model }: Readonly<{ model: ReturnType<typeof useCrawlConnections> }>) {
  const { sources, mutation } = model;
  if (sources.isError)
    return (
      <Notice
        kind="read"
        {...readErrorProps(sources)}
        title="Couldn't load crawl log availability"
        fallback="The request failed or timed out."
      />
    );
  if (!sources.data) return <output>Checking crawl log availability…</output>;
  if (sources.data.availability === 'available') return <CrawlLogSetup model={model} />;
  return (
    <>
      <Notice kind="mutation" error={mutation.error} act="update the crawl-log source" />
      <CrawlLogAvailabilityNotice availability={sources.data.availability} />
    </>
  );
}
function StallDetail({ source }: Readonly<{ source: z.infer<typeof crawlSourceSchema> }>) {
  if (!source.stall_reason) return null;
  const failure = source.pull?.verification_failure;
  return (
    <>
      <JoinMark />
      <span>
        {stallReasonLabel(source.stall_reason)}
        {failure ? ' ' + verificationFailureLabel(failure) : ''}
      </span>
    </>
  );
}
function diagnosticsText(source: z.infer<typeof crawlSourceSchema>): string {
  const counts = [
    [source.rejected_lines, 'rejected'],
    [source.overlapping_lines, 'overlapping'],
    [source.unsupported_uploads, 'unsupported uploads'],
    [source.unsupported_batches, 'unsupported batches'],
  ] as const;
  const found = counts.filter(([count]) => count > 0);
  return found.length
    ? found.map(([count, word]) => `${formatCount(count)} ${word}`).join(' · ')
    : 'No problems';
}
function SourceDiagnostics({
  items,
  canManage,
  onRotate,
  onRevoke,
  onSetup,
}: Readonly<{
  items: z.infer<typeof crawlSourceSchema>[];
  canManage: boolean;
  onRotate: (source: z.infer<typeof crawlSourceSchema>) => void;
  onRevoke: (source: z.infer<typeof crawlSourceSchema>) => void;
  onSetup: (id: string) => void;
}>) {
  return (
    <DataTable label="Crawl log source diagnostics" columns={SOURCE_COLUMNS}>
      {items.map((s) => (
        <TableRow key={s.id}>
          <TableCell>
            <TableCellLines
              primary={s.host}
              secondary={
                <>
                  <Joined parts={[setupLabel(s.setup), words(s.connection), words(s.state)]} />
                  <StallDetail source={s} />
                </>
              }
            />
          </TableCell>
          <TableCell>
            <TableCellLines
              primary={collectionPointLabel(s.collection_point)}
              secondary={
                <>
                  Sampling: {words(s.sampling.kind)}
                  {s.sampling.kind === 'sampled' ? ' ' + s.sampling.rate : ''}
                  {s.sampling.kind === 'filtered' ? ' ' + s.sampling.description : ''}
                </>
              }
            />
          </TableCell>
          <TableCell>
            <TableCellLines
              primary={<DisplayTime value={s.last_accepted_batch} fallback="Awaiting data" />}
              secondary={
                <>
                  Processed{' '}
                  <DisplayTime value={s.last_processed_at} fallback="Awaiting processing" />
                  {s.pull ? (
                    <>
                      <JoinMark />
                      Drained{' '}
                      <DisplayTime value={s.pull.last_drained_at} fallback="Not drained yet" />
                    </>
                  ) : null}
                </>
              }
            />
          </TableCell>
          <TableCell>
            {s.last_accepted_batch ? diagnosticsText(s) : <Absence state="not_measured" />}
          </TableCell>
          <TableActionsCell>
            {canManage && s.status === 'active' ? (
              <Menu>
                <MenuTrigger asChild>
                  <IconButton icon={MoreHorizontal} label={`${s.host} actions`} />
                </MenuTrigger>
                <MenuContent align="end">
                  {s.kind === 'webhook' ? (
                    <MenuItem icon={<Icon icon={RotateCcw} />} onSelect={() => onRotate(s)}>
                      Rotate token
                    </MenuItem>
                  ) : null}
                  {s.kind === 'pull' ? (
                    <MenuItem icon={<Icon icon={PlugZap} />} onSelect={() => onSetup(s.id)}>
                      Set up and verify
                    </MenuItem>
                  ) : null}
                  <MenuItem icon={<Icon icon={Trash2} />} danger onSelect={() => onRevoke(s)}>
                    Revoke
                  </MenuItem>
                </MenuContent>
              </Menu>
            ) : null}
          </TableActionsCell>
        </TableRow>
      ))}
    </DataTable>
  );
}
type RotateTokenProps = Readonly<{
  source: z.infer<typeof crawlSourceSchema>;
  projectId: string;
  workspaceId: string;
  onClose: () => void;
}>;
function RotateTokenDialog({
  source,
  ...props
}: Omit<RotateTokenProps, 'source'> & Readonly<{ source: RotateTokenProps['source'] | null }>) {
  return source ? <RotateToken key={source.id} source={source} {...props} /> : null;
}
function RotateToken({ source, projectId, workspaceId, onClose }: RotateTokenProps) {
  const rotate = useMutation(aiTrafficMutations.source({ workspaceId, projectId }));
  const run = () => rotate.mutate({ kind: 'rotate', id: source.id });
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !rotate.isPending) onClose();
      }}
      title="Rotate token"
      description={`Issue a new token for ${source.host}? The current token stops working.`}
      footer={
        rotate.isSuccess ? (
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="quiet" onClick={onClose} disabled={rotate.isPending}>
              Cancel
            </Button>
            <Button
              variant="primary"
              pending={rotate.isPending}
              pendingLabel="Rotating…"
              onClick={run}
            >
              {rotate.isError ? 'Rotate again' : 'Rotate token'}
            </Button>
          </>
        )
      }
    >
      <Notice kind="mutation" error={rotate.error} act="rotate the token" />
      {rotate.isSuccess ? <IssuedToken issued={{ ...rotate.data, setup: source.setup }} /> : null}
    </Dialog>
  );
}
