import { SkeletonBlock, SkeletonFrame, TEXT_WIDTHS } from '@/components/ui/skeleton-block';

export function Skeleton({
  label = 'Loading',
  className,
  lines = 3,
}: Readonly<{ label?: string; className?: string; lines?: 1 | 2 | 3 }>) {
  return (
    <SkeletonFrame label={label} variant="text" className={className}>
      <span className="grid gap-2">
        {TEXT_WIDTHS.slice(0, lines).map((width) => (
          <SkeletonBlock key={width} height="4" width={width} />
        ))}
      </span>
    </SkeletonFrame>
  );
}
