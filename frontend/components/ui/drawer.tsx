import * as DialogPrimitive from '@radix-ui/react-dialog';
import type { ReactNode, RefObject } from 'react';

import {
  OverlayClose,
  OverlayFooter,
  OverlayShell,
  type OverlayWidth,
} from '@/components/ui/overlay-shell';
import { useReturnFocus } from '@/components/ui/return-focus';
import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';
import { SurfaceContext } from '@/components/ui/section';

const DRAWER_PANE =
  'grid min-h-0 flex-1 grid-cols-1 content-start gap-panel-inset overflow-x-hidden overflow-y-auto overscroll-contain p-panel-inset';

export function DrawerNav({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="border-rule desktop:border-e desktop:border-b-0 desktop:py-panel-inset desktop:ps-4 desktop:pe-2 border-b px-3">
      {children}
    </div>
  );
}

export function DrawerPane({
  children,
  label,
  scrollRef,
}: Readonly<{ children: ReactNode; label?: string; scrollRef?: RefObject<HTMLElement | null> }>) {
  return (
    <section ref={scrollRef} aria-label={label} className={DRAWER_PANE}>
      {children}
    </section>
  );
}

const DRAWER_WIDTH = {
  narrow: 'narrow',
  wide: 'form',
  split: 'prose',
  rail: 'rail',
} as const satisfies Record<string, OverlayWidth>;

function focusFirstField(event: Event) {
  if (!(event.target instanceof HTMLElement)) return;
  const field = event.target.querySelector<HTMLElement>('textarea:not(:disabled)');
  if (!field) return;
  event.preventDefault();
  field.focus();
}

export function Drawer({
  open,
  onOpenChange,
  title,
  eyebrow,
  description,
  children,
  footer,
  body = 'scroll',
  closeLabel = 'Close drawer',
  side = 'right',
  hideHeader = false,
  width = 'narrow',
  focusField = false,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  eyebrow?: string;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  body?: 'scroll' | 'dock';
  closeLabel?: string;
  side?: 'left' | 'right';
  hideHeader?: boolean;
  width?: keyof typeof DRAWER_WIDTH;
  focusField?: boolean;
}>) {
  const returnFocus = useReturnFocus(open);
  const close = hideHeader ? (
    <span className="z-base absolute top-3 right-1 flex">
      <OverlayClose label={closeLabel} box="fixed" shape="icon" />
    </span>
  ) : (
    <OverlayClose label={closeLabel} box="fixed" />
  );

  return (
    <OverlayShell
      open={open}
      onOpenChange={onOpenChange}
      placement={side}
      width={side === 'right' ? DRAWER_WIDTH[width] : null}
      described={Boolean(description)}
      onOpenAutoFocus={focusField ? focusFirstField : undefined}
      onCloseAutoFocus={returnFocus}
    >
      <DrawerHeader
        title={title}
        eyebrow={eyebrow}
        description={description}
        hidden={hideHeader}
        close={close}
      />
      <div
        className={cn(
          'flex min-h-0 flex-1 flex-col panel-inset-modal',
          body === 'dock' ? 'overflow-hidden' : DRAWER_PANE,
          body === 'scroll' && footer && 'pb-0',
        )}
      >
        <SurfaceContext value="surface">{children}</SurfaceContext>
      </div>
      {footer ? <OverlayFooter>{footer}</OverlayFooter> : null}
    </OverlayShell>
  );
}

function DrawerHeader({
  title,
  eyebrow,
  description,
  hidden,
  close,
}: Readonly<{
  title: ReactNode;
  eyebrow?: string;
  description?: ReactNode;
  hidden: boolean;
  close: ReactNode;
}>) {
  if (hidden) {
    return (
      <>
        <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
        {description ? (
          <DialogPrimitive.Description className="sr-only">
            {description}
          </DialogPrimitive.Description>
        ) : null}
        {close}
      </>
    );
  }
  return (
    <header className="px-modal pt-modal flex items-start justify-between gap-4">
      <div className="min-w-0">
        {eyebrow ? <p className={cn(textRoleClass('caption-strong'), 'mb-1')}>{eyebrow}</p> : null}
        <DialogPrimitive.Title className={cn(textRoleClass('heading'), 'truncate')}>
          {title}
        </DialogPrimitive.Title>
        {description ? (
          <DialogPrimitive.Description asChild>
            <div className={cn(textRoleClass('description'), 'mt-1')}>{description}</div>
          </DialogPrimitive.Description>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">{close}</div>
    </header>
  );
}
