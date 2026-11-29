const BUSY_DOTS = ['first', 'second', 'third'] as const;

export function BusyRung({ active, label }: Readonly<{ active: boolean; label: string }>) {
  if (!active) return null;
  return (
    <div data-rung="" className="z-base absolute inset-x-0 top-0 flex h-1.5 gap-1">
      <progress className="sr-only" aria-label={label} aria-busy />
      {BUSY_DOTS.map((dot) => (
        <span
          key={dot}
          aria-hidden
          className="bg-accent animate-live-rung block size-1.5 rounded-full"
        />
      ))}
    </div>
  );
}
