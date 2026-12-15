import { useEffect, useRef } from 'react';

import { ExportAction } from '@/components/ui/export-action';
import { downloadCsv } from '@/lib/csv/download';
import {
  searchIntelligenceApi,
  type SearchIntelligenceDataset,
  type SearchIntelligenceRow,
} from '@/lib/api/search-intelligence';
import { SEARCH_COLUMNS_BY_KIND, searchScopeLabel } from '@/lib/config/search-intelligence';
import { useProjectScope } from '@/lib/project/active-project-scope';

export function SearchIntelligenceExport({
  dataset,
  params,
}: Readonly<{
  dataset: SearchIntelligenceDataset;
  params: Parameters<typeof searchIntelligenceApi.rows>[0]['params'];
}>) {
  const { workspaceId, projectId } = useProjectScope();
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), [projectId, workspaceId]);
  const exportSaved = async () => {
    controller.current = new AbortController();
    const signal = controller.current.signal;
    try {
      const exported: SearchIntelligenceRow[] = [];
      let cursor: string | undefined;
      do {
        const saved = await /* NOSONAR */ searchIntelligenceApi.rows(
          { projectId, datasetId: dataset.id, params: { ...params, cursor, limit: 200 } },
          { workspaceId, signal },
        );
        exported.push(...saved.rows);
        cursor = saved.next_cursor ?? undefined;
      } while (cursor);
      signal.throwIfAborted();
      const columns = [
        ...new Set([
          ...(SEARCH_COLUMNS_BY_KIND[dataset.dataset_kind] ?? []).map(({ field }) => field),
          'rank_absolute',
          'cpc_currency',
          'first_seen',
          'provider_updated_at',
        ]),
      ];
      downloadCsv(
        `keyword-research-${dataset.dataset_kind}`,
        ['scope', 'target', 'market', 'language', 'collected_at', ...columns],
        exported.map((row) => [
          searchScopeLabel(dataset.research_scope),
          dataset.target_origin,
          dataset.location_code,
          dataset.language_code,
          dataset.collection_ended_at ?? '',
          ...columns.map((key) => String(row[key] ?? '')),
        ]),
      );
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  };
  return <ExportAction scope="table" formats={['csv']} onExport={exportSaved} />;
}
