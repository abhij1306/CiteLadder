import { cn, emailDisplayName, emailInitials } from '@/lib/utils';

export function Avatar({
  name,
  tone = 'neutral',
}: Readonly<{ name: string; tone?: 'neutral' | 'self' }>) {
  return (
    <span
      aria-hidden
      className={cn(
        'font-emphasis grid shrink-0 place-items-center overflow-hidden border border-transparent uppercase',
        tone === 'self'
          ? 'bg-primary text-on-primary text-caption rounded-mark size-6'
          : 'bg-well text-ink text-caption size-7 rounded-full',
      )}
    >
      {tone === 'self' ? emailDisplayName(name).charAt(0) : emailInitials(name)}
    </span>
  );
}
