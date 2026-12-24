import * as DialogPrimitive from '@radix-ui/react-dialog';
import type { ComponentProps, ReactNode } from 'react';

import { ButtonEmphasis, ButtonLead, IconButton } from '@/components/ui/button';
import { OneRefreshNotice } from '@/components/ui/retained-read';
import { SHEET_FACE } from '@/components/ui/slip';
import { X } from '@/lib/icons-shell';
import { cn } from '@/lib/utils';

const SCRIM = 'bg-scrim z-overlay fixed inset-0';

const CENTRED = 'left-1/2 w-dialog-fit -translate-x-1/2';

const DIALOG = { scrim: 'dialog-overlay', panel: 'dialog-panel', side: false } as const;
const DRAWER = { scrim: 'drawer-overlay', panel: 'drawer-panel', side: true } as const;
const EDGE = 'inset-y-2 w-[calc(100vw_-_1rem)]';

const PLACEMENT = {
  center: { ...DIALOG, place: cn(CENTRED, 'top-1/2 max-h-[80dvh] -translate-y-1/2') },
  top: { ...DIALOG, place: cn(CENTRED, 'top-16 max-h-dialog-max') },
  right: { ...DRAWER, place: cn(EDGE, 'right-2') },
  left: { ...DRAWER, place: cn(EDGE, 'phone:max-w-80 left-2 max-w-68') },
} as const;

export type OverlayPlacement = keyof typeof PLACEMENT;

const OVERLAY_WIDTH = {
  flow: 'max-w-flow',
  narrow: 'max-w-narrow',
  form: 'max-w-form',
  prose: 'max-w-prose',
  detail: 'max-w-detail',
  rail: 'max-w-rail',
  answer: 'max-w-answer',
} as const;

export type OverlayWidth = keyof typeof OVERLAY_WIDTH;

type ContentProps = ComponentProps<typeof DialogPrimitive.Content>;

export function OverlayShell({
  open,
  onOpenChange,
  placement,
  width,
  described,
  role,
  place,
  className,
  onOpenAutoFocus,
  onCloseAutoFocus,
  children,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  placement: OverlayPlacement;
  width: OverlayWidth | null;
  described: boolean;
  role?: 'dialog' | 'alertdialog';
  place?: 'answer' | 'center';
  className?: string;
  onOpenAutoFocus?: ContentProps['onOpenAutoFocus'];
  onCloseAutoFocus: ContentProps['onCloseAutoFocus'];
  children: ReactNode;
}>) {
  const { scrim, panel, side, place: placed } = PLACEMENT[placement];
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <ButtonEmphasis value={null}>
          <ButtonLead value={false}>
            <DialogPrimitive.Overlay className={cn(scrim, SCRIM)} />
            <DialogPrimitive.Content
              {...(role ? { role } : {})}
              data-overlay=""
              data-dialog-place={place}
              data-side={side ? placement : undefined}
              {...(described ? {} : { 'aria-describedby': undefined })}
              onOpenAutoFocus={onOpenAutoFocus}
              onCloseAutoFocus={onCloseAutoFocus}
              className={cn(
                SHEET_FACE,
                panel,
                'z-modal fixed flex flex-col overflow-hidden',
                placed,
                width && OVERLAY_WIDTH[width],
                className,
              )}
            >
              <OneRefreshNotice>{children}</OneRefreshNotice>
            </DialogPrimitive.Content>
          </ButtonLead>
        </ButtonEmphasis>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export function OverlayClose({
  label,
  box,
  shape = 'close',
}: Readonly<{ label: string; box: 'corner' | 'fixed'; shape?: 'close' | 'icon' }>) {
  return (
    <DialogPrimitive.Close asChild>
      <IconButton icon={X} label={label} tooltip={false} shape={shape} box={box} />
    </DialogPrimitive.Close>
  );
}

export function OverlayFooter({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <footer className="p-modal phone:flex-wrap phone:[&>:not(:empty):not([data-button-variant])]:basis-full flex items-center justify-end gap-2">
      {children}
    </footer>
  );
}
