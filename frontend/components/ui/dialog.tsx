import * as DialogPrimitive from '@radix-ui/react-dialog';
import type { ReactNode } from 'react';

import { X } from '@/lib/icons';
import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';
import { Button, ButtonEmphasis, IconButton } from './button';
import { SurfaceContext } from '@/components/ui/section';
import { SHEET_FACE } from '@/components/ui/slip';
import { CONTROL, useReturnFocus } from '@/components/ui/return-focus';

import './dialog.css';

export const SCRIM = 'bg-scrim z-overlay fixed inset-0';

const FIELD =
  'input:not([type=hidden], [type=checkbox], [type=radio], [type=button], [type=submit], [type=reset]), textarea, select';
function leadingField(content: EventTarget | null): HTMLElement | null {
  if (!(content instanceof HTMLElement)) return null;
  const first = [
    ...(content.querySelector('[data-dialog-body]')?.querySelectorAll<HTMLElement>(CONTROL) ?? []),
  ].find((node) => !node.matches(':disabled'));
  return first?.matches(FIELD) ? first : null;
}
function DialogHeader({
  title,
  description,
  toolbar,
  danger,
}: Readonly<{
  title: ReactNode;
  description?: ReactNode;
  toolbar?: ReactNode;
  danger: boolean;
}>) {
  return (
    <header className={cn('flex items-start gap-3 p-modal', !danger && 'pe-14')}>
      <div className="min-w-0 flex-1">
        <DialogPrimitive.Title className={cn(textRoleClass('heading'), 'text-balance')}>
          {title}
        </DialogPrimitive.Title>
        {description ? (
          <DialogPrimitive.Description asChild>
            <div className={cn(textRoleClass('description'), 'mt-1')}>{description}</div>
          </DialogPrimitive.Description>
        ) : null}
        {toolbar ? (
          <div className="mt-3 flex min-w-0 flex-wrap items-center gap-2">{toolbar}</div>
        ) : null}
      </div>
    </header>
  );
}

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  toolbar,
  tone = 'default',
  width = 'narrow',
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  toolbar?: ReactNode;
  tone?: 'default' | 'danger';
  width?: 'narrow' | 'wide' | 'prose' | 'detail' | 'answer';
}>) {
  const returnFocus = useReturnFocus(open);
  const danger = tone === 'danger';
  const answer = !danger && width === 'answer';

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <ButtonEmphasis value={null}>
          <DialogPrimitive.Overlay className={cn('dialog-overlay', SCRIM)} />
          <DialogPrimitive.Content
            role={danger ? 'alertdialog' : 'dialog'}
            data-overlay=""
            data-dialog-place={answer ? 'answer' : 'center'}
            {...(description ? {} : { 'aria-describedby': undefined })}
            onOpenAutoFocus={(event) => {
              const target = leadingField(event.target);
              if (!target) return;
              event.preventDefault();
              target.focus();
            }}
            onCloseAutoFocus={returnFocus}
            className={cn(
              SHEET_FACE,
              'dialog-panel z-modal fixed left-1/2 flex w-dialog-fit -translate-x-1/2 flex-col overflow-hidden',
              answer
                ? 'max-w-270 top-16 h-full max-h-dialog-max'
                : 'top-1/2 max-h-[80dvh] -translate-y-1/2',
              !answer && overlayWidth(danger || width === 'answer' ? 'narrow' : width),
            )}
          >
            <div className="contents">
              <DialogHeader
                title={title}
                description={description}
                toolbar={toolbar}
                danger={danger}
              />
              {danger ? null : (
                <DialogPrimitive.Close asChild>
                  <IconButton
                    icon={X}
                    label="Close dialog"
                    tooltip={false}
                    shape="close"
                    box="corner"
                  />
                </DialogPrimitive.Close>
              )}
              <DialogBody footer={footer}>{children}</DialogBody>
            </div>
          </DialogPrimitive.Content>
        </ButtonEmphasis>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function DialogBody({ children, footer }: Readonly<{ children?: ReactNode; footer?: ReactNode }>) {
  const hasBody = children != null;
  return (
    <>
      {hasBody ? (
        <div
          data-dialog-body=""
          className={cn(
            'text-ink gap-panel-inset px-panel-inset panel-inset-modal flex min-h-0 flex-1 flex-col overflow-auto overscroll-contain',
            !footer && 'pb-panel-inset',
          )}
        >
          <SurfaceContext value="surface">{children}</SurfaceContext>
        </div>
      ) : null}
      {footer ? <OverlayFooter>{footer}</OverlayFooter> : null}
    </>
  );
}

export function OverlayFooter({ children }: Readonly<{ children: ReactNode }>) {
  return <footer className="p-modal flex items-center justify-end gap-2">{children}</footer>;
}

function overlayWidth(width: 'narrow' | 'wide' | 'prose' | 'detail'): string {
  switch (width) {
    case 'narrow':
      return 'max-w-flow';
    case 'wide':
      return 'max-w-form';
    case 'prose':
      return 'max-w-prose';
    case 'detail':
      return 'max-w-detail';
    default: {
      const unhandled: never = width;
      return unhandled;
    }
  }
}

export type ConfirmRequest = {
  question: string;
  body: ReactNode;
  confirmLabel: ReactNode;
  destructive?: boolean;
  onConfirm: () => void;
};

export function ConfirmDialog({
  request,
  onCancel,
  pending = false,
  children,
}: Readonly<{
  request: ConfirmRequest | null;
  onCancel: () => void;
  pending?: boolean;
  children?: ReactNode;
}>) {
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      tone={request?.destructive ? 'danger' : 'default'}
      title={request ? `${request.question}?` : ''}
      description={request?.body}
      footer={
        <>
          <Button variant="quiet" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            variant={request?.destructive ? 'danger-confirm' : 'primary'}
            onClick={request?.onConfirm}
            pending={pending}
          >
            {request?.confirmLabel}
          </Button>
        </>
      }
    >
      {children}
    </Dialog>
  );
}
