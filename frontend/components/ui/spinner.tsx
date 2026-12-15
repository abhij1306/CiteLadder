import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

const SPINNER_TONE = { accent: 'text-accent', inherit: undefined } as const;

export function Spinner({
  label,
  showLabel = false,
  tone = 'accent',
  className,
}: Readonly<{
  label?: string;
  showLabel?: boolean;
  tone?: keyof typeof SPINNER_TONE;
  className?: string;
}>) {
  const Root = label ? 'output' : 'span';
  return (
    <Root
      aria-label={label && !showLabel ? label : undefined}
      aria-hidden={label ? undefined : true}
      className={cn(
        'inline-flex shrink-0 items-center gap-2 align-middle',
        SPINNER_TONE[tone],
        className,
      )}
    >
      <span
        aria-hidden
        className="animate-busy-ring block size-3.5 shrink-0 rounded-full border-2 border-current border-t-transparent"
      />
      {label && showLabel ? <span className={textRoleClass('description')}>{label}</span> : null}
    </Root>
  );
}
