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
import { Button } from '@/components/ui/button';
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
import { collectionPointLabel, words } from '@/lib/ai-traffic/vocabulary';
import { SinkFilterUpdates } from './gcp-pull-setup';
import {
  CrawlSourceRows,
  SourceMenu,
  StallDetail,
  TokenNote,
  diagnosticsText,
  setupLabel,
  type CrawlSource,
  type SourceHandlers,
} from './crawl-source-rows';
import { StatusMark } from '@/components/ui/status-mark';
import { Inline, Stack } from '@/components/ui/layout';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { Section, SectionHeader, SectionTitle } from '@/components/ui/section';

const SOURCE_COLUMNS: readonly DataTableColumn[] = [
  { key: 'source', kind: 'identity', label: 'Source' },
  { key: 'collection', label: 'Collection and sampling', priority: 'low' },
  { key: 'freshness', label: 'Last accepted', width: 'stamp', priority: 'low' },
  { key: 'diagnostics', label: 'Diagnostics', width: 'name' },
  { key: 'manage', label: 'Manage', kind: 'actions', width: 'action' },
];
export type SourceTable = (parts: Readonly<{ rows: ReactNode; extras: ReactNode }>) => ReactNode;

export function CrawlLogConnections({
  open,
  onOpenChange,
  headerWhenEmpty = true,
  dialogOnly = false,
  renderTable,
}: Readonly<{
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  headerWhenEmpty?: boolean;
  dialogOnly?: boolean;
  renderTable?: SourceTable;
}> = {}) {
  const { activeProject } = useProjectContext(),
    canManage = useWorkspaceCapability('manage_credentials');
  if (!activeProject) return renderTable ? renderTable({ rows: null, extras: null }) : null;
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
      dialogOnly={dialogOnly}
      renderTable={renderTable}
    />
  );
}
function Connections({
  headerWhenEmpty,
  dialogOnly,
  renderTable,
  ...input
}: CrawlConnectionInput & {
  headerWhenEmpty: boolean;
  dialogOnly: boolean;
  renderTable: SourceTable | undefined;
}) {
  const model = useCrawlConnections(input);
  const { sources, canManage, open, setOpen, setIssued, mutation } = model;
  const [revoking, setRevoking] = useState<z.infer<typeof crawlSourceSchema> | null>(null);
  const [rotating, setRotating] = useState<z.infer<typeof crawlSourceSchema> | null>(null);
  const dialog = <SetupDialog model={model} />;
  if (dialogOnly) return dialog;
  const handlers: SourceHandlers = {
    onRotate: setRotating,
    onRevoke: setRevoking,
    onSetup: (id) => {
      setIssued({ id, token: null, setup: 'gcp_pubsub_pull' });
      setOpen(true);
    },
  };
  const items = sources.data?.items ?? [];
  const body = (
    <>
      <SourcesRead model={model} />
      {!renderTable && items.length ? (
        <SourceDiagnostics items={items} canManage={canManage} {...handlers} />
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
      {dialog}
    </>
  );
  if (renderTable)
    return renderTable({
      rows: <CrawlSourceRows items={items} canManage={canManage} {...handlers} />,
      extras: body,
    });
  if (!headerWhenEmpty && !items.length) return body;
  return (
    <Section id="crawl-log-connections" aria-label="Crawl log connections" tray>
      <ConnectionsHead
        empty={sources.data?.items.length === 0}
        unavailable={setupState(sources).unavailable}
        canManage={canManage}
        onConnect={() => {
          setIssued(null);
          setOpen(true);
        }}
      />
      {body}
    </Section>
  );
}

type CrawlModel = ReturnType<typeof useCrawlConnections>;

function SetupDialog({ model }: Readonly<{ model: CrawlModel }>) {
  const { setupAvailable } = setupState(model.sources);
  return (
    <Dialog
      open={model.open}
      onOpenChange={(next) => {
        model.setOpen(next);
        if (!next) model.setIssued(null);
      }}
      title="Connect crawl logs"
      description={setupAvailable ? 'One live source per host. Uploads are backfill.' : undefined}
      width="wide"
      footer={setupAvailable ? <CrawlLogSetupSubmit model={model} /> : undefined}
    >
      <CrawlLogCredential model={model} />
      <SetupAvailability model={model} />
    </Dialog>
  );
}

function SourcesRead({ model }: Readonly<{ model: CrawlModel }>) {
  const { sources } = model;
  if (isUnread(sources))
    return (
      <StateBlock
        kind="error"
        {...readErrorProps(sources)}
        title="Couldn't load the crawl log sources"
        fallback="The request failed or timed out."
      />
    );
  if (!sources.data) return null;
  return (
    <>
      <StaleNotice read={sources} subject="the crawl log sources" />
      <CrawlLogAvailabilityNotice availability={sources.data.availability} />
    </>
  );
}

function ConnectionsHead({
  empty,
  unavailable,
  canManage,
  onConnect,
}: Readonly<{ empty: boolean; unavailable: boolean; canManage: boolean; onConnect: () => void }>) {
  return (
    <SectionHeader
      actions={
        unavailable ? undefined : (
          <ActionButton action="connectCrawlLogs" onClick={onConnect} disabled={!canManage} />
        )
      }
    >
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
    setupAvailable: !isUnread(sources) && availability === 'available',
    unavailable: availability !== undefined && availability !== 'available',
  };
}
function SetupAvailability({ model }: Readonly<{ model: ReturnType<typeof useCrawlConnections> }>) {
  const { sources, mutation } = model;
  if (isUnread(sources))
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
function SourceDiagnostics({
  items,
  canManage,
  onRotate,
  onRevoke,
  onSetup,
}: SourceHandlers & Readonly<{ items: CrawlSource[]; canManage: boolean }>) {
  return (
    <DataTable label="Crawl log source diagnostics" columns={SOURCE_COLUMNS}>
      {items.map((s) => (
        <TableRow key={s.id}>
          <TableCell>
            <Stack as="span" gap="tight" box="shrink">
              <TableCellLines
                primary={s.host}
                secondary={
                  <>
                    <Joined parts={[setupLabel(s.setup), words(s.connection), words(s.state)]} />
                    <StallDetail source={s} />
                  </>
                }
              />
              <TokenNote source={s} />
            </Stack>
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
              <SourceMenu source={s} onRotate={onRotate} onRevoke={onRevoke} onSetup={onSetup} />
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
