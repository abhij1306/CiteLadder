import { PageShape, SkeletonFrame } from '@/components/ui/skeleton-block';

export function ToolbarTableLoading({
  label,
  columns,
  rows,
}: Readonly<{ label: string; columns: number; rows?: number }>) {
  return (
    <SkeletonFrame label={label} variant="table" className="grid min-w-0">
      <PageShape shape={{ kind: 'table', columns, rows, toolbar: true }} />
    </SkeletonFrame>
  );
}
