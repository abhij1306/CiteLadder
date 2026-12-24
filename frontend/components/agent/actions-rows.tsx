import { useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';

import { ClampText } from '@/components/ui/clamp-text';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import type { ProgressValue } from '@/components/ui/status-mark';
import { StatusMark } from '@/components/ui/status-mark';
import { TableCell, TableRow, TableSelectCell } from '@/components/ui/table';
import { TextLink } from '@/components/ui/text-link';
import { WorkRowsMore } from '@/components/ui/work-rows';
import { useProjectHref } from '@/lib/navigation/project-destination';
import { actionTarget } from '@/lib/agent/action-title';
import { groupingParams, type GroupingRef, type TreeGrouping } from '@/lib/agent/action-tree';
import { approachLabel, familyLabel, IMPACT_LABEL, targetKindLabel } from '@/lib/agent/vocabulary';
import { actionsQueries, type Action, type ActionStatus } from '@/lib/api/actions';
import { ACTIONS_GROUPING_PAGE_SIZE } from '@/lib/config/agent';
import { formatCount, pluralCount } from '@/lib/format';
import { useWorkspaceCapability } from '@/lib/project/project-context';
import { firstSentence } from '@/lib/site-health/issues';

import { useActionsPageContext } from './actions-page-context';

const ACTION_COLUMNS: readonly DataTableColumn[] = [
  { key: 'action', label: 'Action', kind: 'identity' },
  { key: 'scope', label: 'Scope', width: 'category', priority: 'low' },
  { key: 'impact', label: 'Impact', width: 'status' },
  { key: 'source', label: 'Source', width: 'name', priority: 'low' },
];
const SELECTABLE_COLUMNS: readonly DataTableColumn[] = [
  { key: 'select', label: 'Select', hideLabel: true, width: 'control' },
  ...ACTION_COLUMNS,
];

const SCOPE_BY_KIND: Readonly<Record<string, string>> = {
  prompt: '1 prompt',
  planned_page: 'New page',
  page: '1 URL',
  earned_page: 'Outreach',
  query: '1 query',
  product: '1 product',
  category: '1 category',
};

export const ACTION_PROGRESS: Record<ActionStatus, ProgressValue> = {
  open: 'open',
  in_progress: 'active',
  done: 'done',
  dismissed: 'declined',
};

export function scopeLabel(action: Pick<Action, 'target_kind' | 'page_count'>): string {
  if (action.target_kind === 'issue_family') {
    if (action.page_count === null) return 'Not stated';
    return action.page_count > 0 ? pluralCount(action.page_count, 'URL') : 'Whole site';
  }
  return SCOPE_BY_KIND[action.target_kind] ?? 'Not stated';
}

export function sourceLabel(action: Pick<Action, 'families' | 'origin'>): string {
  return (
    familyLabel(action.families[0] ?? '') ?? (action.origin === 'agent' ? 'Agent' : 'Not stated')
  );
}

export function Impact({ band }: Readonly<{ band: Action['priority_band'] }>) {
  if (!band) return <span>Not scored</span>;
  return (
    <StatusMark variant="priority" value={band}>
      {IMPACT_LABEL[band]}
    </StatusMark>
  );
}

export function GroupingRows({
  refOf,
  grouping,
}: Readonly<{ refOf: GroupingRef; grouping: TreeGrouping }>) {
  const { scope, view } = useActionsPageContext();
  const mayWrite = useWorkspaceCapability('write');
  const [more, setMore] = useState(false);
  const cursor = grouping.next_cursor;
  const extra = useInfiniteQuery({
    ...actionsQueries.groupingRows(
      scope,
      groupingParams({ ref: refOf, groupBy: view.groupBy, filters: view.filters }),
      cursor ?? '',
    ),
    enabled: more && cursor !== null,
  });
  const seen = new Set(grouping.items.map((item) => item.id));
  const rows = [
    ...grouping.items,
    ...(extra.data?.pages.flatMap((page) => page.items) ?? []).filter((item) => !seen.has(item.id)),
  ];
  const rest = grouping.count - rows.length;
  const exhausted = extra.isSuccess && !extra.hasNextPage;
  const showMore = () => {
    if (!more) setMore(true);
    else void extra.fetchNextPage();
  };
  return (
    <DataTable
      label={pluralCount(grouping.count, 'action')}
      columns={mayWrite ? SELECTABLE_COLUMNS : ACTION_COLUMNS}
      footer={
        rest > 0 && cursor !== null && !exhausted ? (
          <WorkRowsMore onClick={showMore} disabled={extra.isFetching}>
            {extra.isFetching
              ? 'Loading…'
              : `Show ${formatCount(Math.min(rest, ACTIONS_GROUPING_PAGE_SIZE))} more`}
          </WorkRowsMore>
        ) : null
      }
    >
      {rows.map((action) => (
        <ActionRow key={action.id} action={action} refOf={refOf} selectable={mayWrite} />
      ))}
    </DataTable>
  );
}

function ActionRow({
  action,
  refOf,
  selectable,
}: Readonly<{ action: Action; refOf: GroupingRef; selectable: boolean }>) {
  const { selection } = useActionsPageContext();
  const navigate = useNavigate();
  const projectHref = useProjectHref();
  const href = `/actions/${action.id}`;
  const title = actionTarget(action);
  const whole = selection.hasGrouping(refOf);
  const caption = [
    action.summary
      ? firstSentence(action.summary)
      : (approachLabel(action.approach) ?? targetKindLabel(action.target_kind)),
    action.origin === 'agent' ? 'From agent work' : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <TableRow onOpen={() => void navigate(projectHref(href))}>
      {selectable ? (
        <TableSelectCell
          label={`Select ${title}`}
          checked={whole || selection.hasRow(action.id)}
          disabled={whole}
          onCheckedChange={() => selection.toggleRow(action.id, refOf)}
        />
      ) : null}
      <TableCell>
        <ClampText box="cell-title">
          <TextLink href={href} underline="hover" truncate box="fill-phone">
            {title}
          </TextLink>
          <ClampText text="caption" box="fill-desktop">
            {caption}
          </ClampText>
        </ClampText>
      </TableCell>
      <TableCell>{scopeLabel(action)}</TableCell>
      <TableCell>
        <Impact band={action.priority_band} />
      </TableCell>
      <TableCell>{sourceLabel(action)}</TableCell>
    </TableRow>
  );
}
