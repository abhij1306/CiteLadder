import { cn } from '@/lib/utils';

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
      data-live-rung=""
      className={cn(
        'inline-flex shrink-0 items-center gap-2 align-middle',
        SPINNER_TONE[tone],
        className,
      )}
    >
      <span aria-hidden className="inline-grid size-3.5 shrink-0 place-items-center">
        <span className="animate-live-rung block size-2 rounded-full bg-current" />
      </span>
      {label && showLabel ? <span className="text-body text-ink-2">{label}</span> : null}
    </Root>
  );
}
