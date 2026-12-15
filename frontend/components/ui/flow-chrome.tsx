import type { ComponentPropsWithoutRef, ReactNode } from 'react';

import { LogoMark } from '@/components/ui/logo-mark';
import { ThemeSwitch } from '@/components/ui/theme-switch';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

export function FlowBar({
  center,
  progress,
  end,
  sticky = false,
  brand = true,
}: Readonly<{
  center?: ReactNode;
  progress?: Readonly<{ step: number; of: number }>;
  end?: ReactNode;
  sticky?: boolean;
  brand?: boolean;
}>) {
  return (
    <header
      className={cn(
        'shrink-0',
        sticky ? 'border-rule bg-ground z-raised sticky top-0 border-b' : 'relative',
      )}
    >
      <div className="min-h-masthead px-gutter grid-cols-lead-body-end grid items-center gap-4">
        {brand ? <HomeLink size={22} box="-ms-1 justify-self-start" /> : <span />}
        {center ?? <span />}
        <div className="flex items-center justify-end gap-2">
          {end}
          <ThemeSwitch />
        </div>
      </div>
      {progress ? (
        <div aria-hidden className="absolute inset-x-0 bottom-0 flex h-0.5">
          {Array.from({ length: progress.of }, (_, index) => (
            <span
              key={index}
              className={cn('h-full flex-1', index < progress.step && 'bg-primary')}
            />
          ))}
        </div>
      ) : null}
    </header>
  );
}

export function HomeLink({
  size,
  box,
}: Readonly<{ size: number; box: '-ms-1 justify-self-start' | 'justify-self-center' }>) {
  return (
    <a
      href="/"
      aria-label="CiteLadder home"
      className={cn('focus-ring text-ink rounded-control inline-flex p-1', box)}
    >
      <LogoMark size={size} />
    </a>
  );
}

export function FlowFooter({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <footer className={cn(textRoleClass('caption'), 'px-gutter py-4 text-center')}>
      {children}
    </footer>
  );
}

export function SetupMain({
  children,
  ...props
}: Readonly<Omit<ComponentPropsWithoutRef<'main'>, 'className' | 'style'>>) {
  return (
    <main {...props} className="controls-lg flex flex-1 flex-col">
      {children}
    </main>
  );
}

const STEP_COLUMN = {
  wide: 'max-w-page mx-auto w-full px-gutter',
  narrow: 'max-w-prose mx-auto w-full px-gutter',
} as const;

export type StepWidth = keyof typeof STEP_COLUMN;

export function StepBody({ width, children }: Readonly<{ width: StepWidth; children: ReactNode }>) {
  return (
    <div className={cn(STEP_COLUMN[width], 'flex flex-1 flex-col gap-4 py-6')}>{children}</div>
  );
}

const FOOT_SURFACE = {
  ground: 'bg-ground',
  panel: 'bg-panel px-panel-inset panel-inset-card',
} as const;

const FOOT_ALIGN = { between: 'justify-between gap-3', end: 'justify-end gap-2' } as const;

export function EdgeFootBar({
  surface = 'ground',
  align = 'between',
  width,
  children,
}: Readonly<{
  surface?: keyof typeof FOOT_SURFACE;
  align?: keyof typeof FOOT_ALIGN;
  width?: StepWidth;
  children: ReactNode;
}>) {
  return (
    <footer className={cn('border-rule z-raised sticky bottom-0 border-t', FOOT_SURFACE[surface])}>
      <div className={cn(width && STEP_COLUMN[width], 'flex items-center py-3', FOOT_ALIGN[align])}>
        {children}
      </div>
    </footer>
  );
}

export function StepConnector({ done }: Readonly<{ done: boolean }>) {
  return <span aria-hidden className={cn('h-px w-10', done ? 'bg-primary' : 'bg-rule')} />;
}
