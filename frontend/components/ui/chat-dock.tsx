import {
  useEffect,
  useState,
  type DragEvent,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from 'react';

import { IconButton } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { DrawerPane } from '@/components/ui/drawer';
import { Icon } from '@/components/ui/icon';
import { FIELD_EDGE } from '@/components/ui/input';
import { LogoMark } from '@/components/ui/logo-mark';
import { MENU_PANEL, menuItemClasses } from '@/components/ui/menu';
import { Pressable } from '@/components/ui/pressable';
import { Tag } from '@/components/ui/tag';
import { UserBubble } from '@/components/ui/user-bubble';
import { ArrowDown, FileText } from '@/lib/icons';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

export function DockedThread({
  children,
  dock,
  onJumpToLatest,
  label,
  scrollRef,
}: Readonly<{
  children: ReactNode;
  dock?: ReactNode;
  onJumpToLatest?: (() => void) | null;
  label?: string;
  scrollRef?: RefObject<HTMLElement | null>;
}>) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <DrawerPane label={label} scrollRef={scrollRef}>
        <div className="gap-panel-inset grid min-w-0 grid-cols-1 content-start">{children}</div>
      </DrawerPane>
      {dock ? (
        <div className="px-panel-inset">
          <ComposerDock onJumpToLatest={onJumpToLatest}>{dock}</ComposerDock>
        </div>
      ) : null}
    </div>
  );
}

export function ComposerDock({
  children,
  onJumpToLatest,
}: Readonly<{ children: ReactNode; onJumpToLatest?: (() => void) | null }>) {
  return (
    <div className="z-sticky relative shrink-0 pt-2">
      {onJumpToLatest ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-full flex justify-center pb-2">
          <IconButton
            icon={ArrowDown}
            label="Jump to latest"
            variant="secondary"
            onClick={onJumpToLatest}
            shape="floating"
            box="float"
          />
        </div>
      ) : null}
      {children}
    </div>
  );
}

export function ComposerFrame({
  onSubmit,
  chips,
  chipsLabel,
  field,
  tools,
  settings,
  submit,
  onFiles,
  layout = 'dock',
}: Readonly<{
  onSubmit: () => void;
  chips?: ReactNode;
  chipsLabel: string;
  field: ReactNode;
  tools?: ReactNode;
  settings?: ReactNode;
  submit: ReactNode;
  onFiles?: (files: File[]) => void;
  layout?: 'dock' | 'opening';
}>) {
  const [dragging, setDragging] = useState(false);
  const carriesFiles = (event: DragEvent) =>
    Boolean(onFiles) && event.dataTransfer.types.includes('Files');
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form // NOSONAR
      className="max-w-chat mx-auto grid w-full min-w-0 grid-cols-1 gap-1"
      onDragOver={(event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node && event.currentTarget.contains(next))) setDragging(false);
      }}
      onDrop={(event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        setDragging(false);
        onFiles?.([...event.dataTransfer.files]);
      }}
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      {layout === 'opening' ? (
        <div
          data-dragging={dragging || undefined}
          className={cn(
            'focus-frame grid min-w-0 grid-cols-1 gap-1 rounded-card p-2 transition-edge duration-fast data-[dragging]:border-focus',
            FIELD_EDGE,
          )}
        >
          {chips ? (
            <ul aria-label={chipsLabel} className="flex min-w-0 flex-wrap items-center gap-2">
              {chips}
            </ul>
          ) : null}
          {field}
          <div className="min-h-control-md flex flex-wrap items-center gap-2">
            <div className="flex min-w-0 items-center gap-1">{tools}</div>
            <div
              className={cn(
                'ms-auto flex min-w-0 flex-wrap items-center justify-end gap-1',
                settings && 'phone:basis-full',
              )}
            >
              {settings}
              {submit}
            </div>
          </div>
        </div>
      ) : (
        <>
          <div
            data-dragging={dragging || undefined}
            className={cn(
              'focus-frame relative flex min-w-0 items-end gap-1 rounded-card p-1 ps-2 transition-edge duration-fast data-[dragging]:border-focus',
              FIELD_EDGE,
            )}
          >
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
              {chips ? (
                <ul aria-label={chipsLabel} className="flex min-w-0 flex-wrap items-center gap-2">
                  {chips}
                </ul>
              ) : null}
              <div className="min-w-[min(12rem,100%)] flex-1">{field}</div>
            </div>
            <div className="shrink-0">{submit}</div>
          </div>
          <div className="min-h-control-md flex flex-wrap items-center gap-2">
            <div className="flex min-w-0 items-center gap-1">{tools}</div>
            <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
              {settings}
            </div>
          </div>
        </>
      )}
    </form>
  );
}

export function AgentThread({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div data-agent-thread="" className="max-w-chat gap-card mx-auto flex w-full min-w-0 flex-col">
      {children}
    </div>
  );
}

export function UserTurn({ text, footer }: Readonly<{ text: string; footer?: ReactNode }>) {
  return (
    <div className="flex justify-end">
      <UserBubble>
        <p className={cn(textRoleClass('plain'), 'wrap-anywhere whitespace-pre-wrap')}>{text}</p>
        {footer}
      </UserBubble>
    </div>
  );
}

export function AgentTurn({
  time,
  meta,
  inProgress = false,
  children,
}: Readonly<{ time?: ReactNode; meta?: ReactNode; inProgress?: boolean; children: ReactNode }>) {
  return (
    <article
      aria-label={inProgress ? 'Agent reply in progress' : 'Agent reply'}
      aria-busy={inProgress || undefined}
      className="flex min-w-0 flex-col gap-3"
    >
      <div className="flex min-h-6 flex-wrap items-center gap-2">
        <LogoMark wordmark={false} variant="compact" />
        <span className={textRoleClass('description')}>Agent</span>
        {time ? <span className={cn(textRoleClass('caption'), 'tabular-nums')}>{time}</span> : null}
        {meta ? <span className={textRoleClass('caption')}>{meta}</span> : null}
      </div>
      <div data-turn-rail="" className="border-rule ms-3 flex min-w-0 flex-col gap-3 border-s ps-4">
        {children}
      </div>
    </article>
  );
}

export function RemovableChip({
  label,
  onRemove,
}: Readonly<{ label: string; onRemove?: () => void }>) {
  return (
    <li className="max-w-full">
      <ChipTag label={label} onRemove={onRemove}>
        {label}
      </ChipTag>
    </li>
  );
}

function ChipTag({
  label,
  onRemove,
  children,
}: Readonly<{ label: string; onRemove?: () => void; children: ReactNode }>) {
  return onRemove ? (
    <Tag kind="removable" removeLabel={label} onRemove={onRemove}>
      {children}
    </Tag>
  ) : (
    <Tag>{children}</Tag>
  );
}

export function PastedTextChip({
  text,
  name,
  onRemove,
}: Readonly<{ text: string; name?: string; onRemove?: () => void }>) {
  const [open, setOpen] = useState(false);
  const lines = text.split('\n').length;
  const label = `${name ?? 'Pasted text'}, ${lines} ${lines === 1 ? 'line' : 'lines'}`;
  return (
    <li className="max-w-full">
      <ChipTag label={label} onRemove={onRemove}>
        <Pressable look="chip" aria-label={`View ${label}`} onClick={() => setOpen(true)}>
          <Icon icon={FileText} size="flush" />
          <span className="truncate">{label}</span>
        </Pressable>
      </ChipTag>
      <Dialog open={open} onOpenChange={setOpen} title={name ?? 'Pasted text'} width="wide">
        <pre className={cn(textRoleClass('plain'), 'font-mono break-words whitespace-pre-wrap')}>
          {text}
        </pre>
      </Dialog>
    </li>
  );
}

export type Suggestion = Readonly<{
  key: string;
  label: string;
  detail?: string;
  aside?: ReactNode;
}>;

export function SuggestionList({
  id,
  label,
  open,
  options,
  selected,
  onPick,
}: Readonly<{
  id: string;
  label: string;
  open: boolean;
  options: readonly Suggestion[];
  selected: number;
  onPick: (index: number) => void;
}>) {
  useEffect(() => {
    if (open) document.getElementById(`${id}-${selected}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [id, open, selected]);
  return (
    <ul
      id={id}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role, jsx-a11y/no-noninteractive-element-to-interactive-role
      role="listbox"
      aria-label={label}
      hidden={!open}
      data-open={open || undefined}
      className={cn(
        MENU_PANEL,
        'absolute inset-x-0 bottom-full mb-0.5 grid max-h-[min(20rem,40dvh)] overflow-auto overscroll-contain popup-from-bottom',
      )}
    >
      {options.map((option, index) => (
        <li key={option.key} role="none">
          <button
            type="button"
            id={`${id}-${index}`}
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
            role="option"
            tabIndex={-1}
            aria-selected={index === selected}
            data-active={index === selected}
            className={menuItemClasses({ className: 'grid h-auto w-full gap-0.5 py-2 text-left' })}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(index)}
          >
            {option.aside ? (
              <span className="flex min-w-0 items-center justify-between gap-2">
                <span className="truncate">{option.label}</span>
                {option.aside}
              </span>
            ) : (
              <span className="truncate">{option.label}</span>
            )}
            {option.detail ? (
              <span className={cn(textRoleClass('caption'), 'truncate')}>{option.detail}</span>
            ) : null}
          </button>
        </li>
      ))}
    </ul>
  );
}
