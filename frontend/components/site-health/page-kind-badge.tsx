import { Tag } from '@/components/ui/tag';
import { Absence } from '@/components/ui/absence';
import { pageKindLabel } from '@/lib/site-health/page-kinds';

export function PageKindBadge({ pageKind }: Readonly<{ pageKind: string | null | undefined }>) {
  if (!pageKind) {
    return <Absence state="not_measured" />;
  }
  return <Tag>{pageKindLabel(pageKind)}</Tag>;
}
