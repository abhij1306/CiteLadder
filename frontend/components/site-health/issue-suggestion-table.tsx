import { useContext, useState } from 'react';

import { META_SUGGESTION_BATCH_MAX, type MetaSuggestionRule } from '@citeladder/contracts';

import {
  CurrentText,
  LEAD_COLUMNS,
  LeadCells,
  METRIC_COLUMNS,
  MetricCells,
  useAffectedPages,
  type PageSelection,
} from '@/components/site-health/issue-url-cells';
import { IssuePagesExport } from '@/components/site-health/issues-export';
import {
  CURRENT_LABEL,
  MetaSuggestionView,
  SUGGESTION_LABEL,
} from '@/components/site-health/meta-suggestion';
import { PageOpenContext } from '@/components/site-health/page-open-context';
import {
  useMetaSuggestions,
  type MetaSuggestionsState,
} from '@/components/site-health/use-meta-suggestions';
import { Button, IconButton } from '@/components/ui/button';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { Icon } from '@/components/ui/icon';
import { Inline } from '@/components/ui/layout';
import { TableCell, TableRow, TableSelectCell } from '@/components/ui/table';
import { Text } from '@/components/ui/typography';
import { formatCount } from '@/lib/format';
import { Sparkles, X } from '@/lib/icons';

const ALL_LABEL = { title: 'Generate all titles', meta_description: 'Generate all descriptions' };

function columnsFor(field: MetaSuggestionsState['field']): readonly DataTableColumn[] {
  return [
    ...LEAD_COLUMNS,
    { key: 'current', label: CURRENT_LABEL[field], priority: 'low' },
    { key: 'suggestion', label: SUGGESTION_LABEL[field], ground: 'draft' },
    ...METRIC_COLUMNS,
  ];
}

function useSelection(given: PageSelection | undefined) {
  const [own, setOwn] = useState<ReadonlySet<string>>(new Set());
  return given ?? { ids: own, onChange: setOwn };
}

function pageTicked(pageIds: readonly string[], ids: ReadonlySet<string>) {
  const ticked = pageIds.filter((id) => ids.has(id)).length;
  if (ticked === 0) return false;
  return ticked === pageIds.length ? true : 'indeterminate';
}

function withIds(ids: ReadonlySet<string>, changed: readonly string[], checked: boolean) {
  const next = new Set(ids);
  for (const id of changed) {
    if (checked) next.add(id);
    else next.delete(id);
  }
  return next;
}

function SelectionActions({
  scope,
  selected,
  suggestions,
  onClear,
}: Readonly<{
  scope: Readonly<{ workspaceId: string; crawlId: string; groupId: string }>;
  selected: readonly string[];
  suggestions: MetaSuggestionsState;
  onClear: () => void;
}>) {
  const over = selected.length > META_SUGGESTION_BATCH_MAX;
  return (
    <Inline gap="item" wrap justify="end">
      <Text variant="body" numeric wrap="nowrap">
        {over
          ? `${formatCount(selected.length)} selected, up to ${META_SUGGESTION_BATCH_MAX} at a time`
          : `${formatCount(selected.length)} selected`}
      </Text>
      <Button
        variant="primary"
        disabled={over || !suggestions.allowed}
        pending={suggestions.requesting}
        onClick={() => suggestions.request({ kind: 'pages', site_url_ids: [...selected] })}
      >
        <Icon icon={Sparkles} />
        Generate for {formatCount(selected.length)}
      </Button>
      <IssuePagesExport {...scope} selected={selected} />
      <IconButton icon={X} label="Clear selection" onClick={onClear} />
    </Inline>
  );
}

export function IssueSuggestionTable({
  rule,
  selection: given,
  ...scope
}: Readonly<{
  workspaceId: string;
  crawlId: string;
  groupId: string;
  ruleId: string;
  rule: MetaSuggestionRule;
  initialPageKind?: string;
  selection?: PageSelection;
}>) {
  const { workspaceId, crawlId, groupId } = scope;
  const openPage = useContext(PageOpenContext);
  const selection = useSelection(given);
  const { rows, table, origin, filters } = useAffectedPages(scope);
  const pageIds = rows.map((row) => row.site_url_id);
  const suggestions = useMetaSuggestions({
    workspaceId,
    crawlId,
    groupId,
    rule,
    siteUrlIds: pageIds,
  });
  const { field } = suggestions;
  const selected = [...selection.ids];
  const clear = () => selection.onChange(new Set());
  return (
    <DataTable
      title="Affected pages"
      columns={columnsFor(field)}
      selection={{
        all: pageTicked(pageIds, selection.ids),
        onAllChange: (checked) => selection.onChange(withIds(selection.ids, pageIds, checked)),
        noun: 'pages on this page',
      }}
      toolbar={{
        ...filters(clear),
        actions: selected.length ? (
          <SelectionActions
            scope={{ workspaceId, crawlId, groupId }}
            selected={selected}
            suggestions={suggestions}
            onClear={clear}
          />
        ) : (
          <>
            <Button
              variant="primary"
              disabled={!suggestions.allowed}
              pending={suggestions.requesting}
              onClick={() => suggestions.request({ kind: 'all' })}
            >
              <Icon icon={Sparkles} />
              {ALL_LABEL[field]}
            </Button>
            <IssuePagesExport workspaceId={workspaceId} crawlId={crawlId} groupId={groupId} />
          </>
        ),
      }}
      {...table}
    >
      {rows.map((row) => {
        const item = suggestions.item(row.site_url_id);
        const current = field === 'title' ? row.title : item?.current;
        return (
          <TableRow
            key={row.site_url_id}
            onOpen={() => openPage?.({ crawlId: row.crawl_id, siteUrlId: row.site_url_id })}
          >
            <TableSelectCell
              label={`Select ${row.display_url}`}
              checked={selection.ids.has(row.site_url_id)}
              onCheckedChange={(checked) =>
                selection.onChange(withIds(selection.ids, [row.site_url_id], checked))
              }
            />
            <LeadCells row={row} origin={origin} />
            <TableCell>
              {field === 'title' || suggestions.read.isSuccess ? (
                <CurrentText text={current} />
              ) : null}
            </TableCell>
            <TableCell ground="draft">
              <MetaSuggestionView
                suggestion={suggestions.suggestion(row.site_url_id)}
                generating={suggestions.generating(row.site_url_id)}
                allowed={suggestions.allowed}
                subject={row.display_url}
                onGenerate={() =>
                  suggestions.request({ kind: 'pages', site_url_ids: [row.site_url_id] })
                }
              />
            </TableCell>
            <MetricCells row={row} />
          </TableRow>
        );
      })}
    </DataTable>
  );
}
