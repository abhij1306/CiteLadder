import { SkeletonBlock, SkeletonFrame, TEXT_WIDTHS } from '@/components/ui/skeleton-block';

export function Skeleton({
  label = 'Loading',
  lines = 3,
}: Readonly<{ label?: string; lines?: 1 | 2 | 3 }>) {
  return (
    <SkeletonFrame label={label} variant="text">
      <span className="grid gap-2">
        {TEXT_WIDTHS.slice(0, lines).map((width) => (
          <SkeletonBlock key={width} height="4" width={width} />
        ))}
      </span>
    </SkeletonFrame>
  );
}
