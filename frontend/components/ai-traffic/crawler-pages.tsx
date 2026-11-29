import { useState } from 'react';
import { Drawer } from '@/components/ui/drawer';
import type { TrafficTableScope } from '@/lib/api/ai-traffic';
import type { TrafficPagesSort } from '@/lib/config/crawl-logs';
import { PagesTable } from '@/components/page-explorer/pages-table';

export function CrawlerPages({
  botId,
  onClose,
  workspaceId,
  projectId,
  filters,
}: TrafficTableScope & Readonly<{ botId: string | null; onClose: () => void }>) {
  const [sort, setSort] = useState<TrafficPagesSort>('requests_desc');
  return (
    <Drawer
      open={!!botId}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Observed crawler pages"
    >
      {botId ? (
        <PagesTable
          workspaceId={workspaceId}
          projectId={projectId}
          filters={{ ...filters, bot_id: botId }}
          sort={sort}
          onSort={setSort}
          onClearFilters={null}
        />
      ) : null}
    </Drawer>
  );
}
