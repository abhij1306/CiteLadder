import * as DialogPrimitive from '@radix-ui/react-dialog';
import type { ReactNode, RefObject } from 'react';

import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';
import { Button } from './button';
import { SurfaceContext } from '@/components/ui/section';
import { HeldPanelsContext } from '@/components/ui/tabs';
import { CONTROL, useReturnFocus } from '@/components/ui/return-focus';
import {
  OverlayClose,
  OverlayFooter,
  OverlayShell,
  type OverlayWidth,
} from '@/components/ui/overlay-shell';

import './dialog.css';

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

function AnswerBar({
  title,
  toolbar,
  actions,
}: Readonly<{ title: ReactNode; toolbar?: ReactNode; actions?: ReactNode }>) {
  return (
    <header className="border-rule px-modal phone:items-start flex min-w-0 items-center gap-2 border-b py-3">
      <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <div className="phone:basis-full flex min-w-0 flex-1 flex-wrap items-center gap-2">
          {toolbar}
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      <OverlayClose label="Close dialog" box="fixed" shape="icon" />
    </header>
  );
}

const DIALOG_WIDTH = {
  narrow: 'flow',
  wide: 'form',
  prose: 'prose',
  detail: 'detail',
  answer: 'answer',
} as const satisfies Record<string, OverlayWidth>;

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  toolbar,
  actions,
  tone = 'default',
  width = 'narrow',
  returnFocusRef,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  toolbar?: ReactNode;
  actions?: ReactNode;
  tone?: 'default' | 'danger';
  width?: keyof typeof DIALOG_WIDTH;
  returnFocusRef?: RefObject<HTMLElement | null>;
}>) {
  const returnFocus = useReturnFocus(open, returnFocusRef);
  const danger = tone === 'danger';
  const answer = !danger && width === 'answer';

  return (
    <OverlayShell
      open={open}
      onOpenChange={onOpenChange}
      placement={answer ? 'top' : 'center'}
      width={DIALOG_WIDTH[danger ? 'narrow' : width]}
      described={Boolean(description)}
      role={danger ? 'alertdialog' : 'dialog'}
      place={answer ? 'answer' : 'center'}
      className={answer ? 'h-full' : undefined}
      onOpenAutoFocus={(event) => {
        const target = leadingField(event.target);
        if (!target) return;
        event.preventDefault();
        target.focus();
      }}
      onCloseAutoFocus={returnFocus}
    >
      <div className="contents">
        {answer ? (
          <AnswerBar title={title} toolbar={toolbar} actions={actions} />
        ) : (
          <>
            <DialogHeader
              title={title}
              description={description}
              toolbar={toolbar}
              danger={danger}
            />
            {danger ? null : <OverlayClose label="Close dialog" box="corner" />}
          </>
        )}
        <DialogBody footer={footer} inset={answer}>
          {children}
        </DialogBody>
      </div>
    </OverlayShell>
  );
}

function DialogBody({
  children,
  footer,
  inset = false,
}: Readonly<{ children?: ReactNode; footer?: ReactNode; inset?: boolean }>) {
  const hasBody = children != null;
  return (
    <>
      {hasBody ? (
        <div
          data-dialog-body=""
          className={cn(
            'text-ink gap-panel-inset px-panel-inset panel-inset-modal flex min-h-0 flex-1 flex-col overflow-auto overscroll-contain',
            !footer && 'pb-panel-inset',
            inset && 'pt-panel-inset',
          )}
        >
          <SurfaceContext value="surface">
            <HeldPanelsContext value>{children}</HeldPanelsContext>
          </SurfaceContext>
        </div>
      ) : null}
      {footer ? <OverlayFooter>{footer}</OverlayFooter> : null}
    </>
  );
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
