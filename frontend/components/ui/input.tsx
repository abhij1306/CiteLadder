import type { ComponentPropsWithoutRef, ReactNode, Ref } from 'react';

import { IconButton } from '@/components/ui/button';
import type { IconGlyph } from '@/lib/icons';
import { cn } from '@/lib/utils';

export const FIELD_EDGE =
  'bg-panel border border-transparent site:bg-well app:shadow-[var(--shadow-field,0_0_transparent)] app:not-disabled:hover:bg-field-hover';

const FIELD_SHAPE =
  'text-body min-h-control-md w-full rounded-control px-field-x text-ink transition-field duration-fast app:duration-fast';

export const FIELD_BOX = `${FIELD_EDGE} ${FIELD_SHAPE}`;

export const TRIGGER_BOX = `face bg-raised border border-transparent hover:bg-raised-2 data-[state=open]:bg-raised-2 app:shadow-[var(--shadow-field,0_0_transparent)] app:not-disabled:hover:bg-field-hover ${FIELD_SHAPE}`;

const inputWidths = {
  fill: '',
  quantity: 'w-16 text-center tabular-nums',
  grow: 'min-w-0 flex-1',
  name: 'min-w-56 flex-1',
  'grow-basis': 'min-w-0 flex-1 basis-32',
} as const;

export const NUMBER_FIELD =
  'appearance-textfield [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none';

const SEARCH_INPUT =
  'appearance-textfield [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-decoration]:hidden';

function fieldKind(search: boolean, type: string | undefined) {
  return cn(search && SEARCH_INPUT, type === 'number' && NUMBER_FIELD);
}

const INPUT_ROOM = {
  none: undefined,
  end: 'pe-9',
  both: 'pe-9 pl-10',
} as const;

export function Input({
  search = false,
  startContent,
  endContent,
  endContentFlush = false,
  width = 'fill',
  room = 'none',
  ref,
  ...props
}: Readonly<
  Omit<ComponentPropsWithoutRef<'input'>, 'size' | 'width' | 'className' | 'style'> & {
    width?: keyof typeof inputWidths;
    search?: boolean;
    room?: keyof typeof INPUT_ROOM;
    startContent?: ReactNode;
    endContent?: ReactNode;
    endContentFlush?: boolean;
    ref?: Ref<HTMLInputElement>;
  }
>) {
  if (!startContent && !endContent) {
    return (
      <input
        ref={ref}
        className={cn(
          'focus-input',
          FIELD_BOX,
          'placeholder:text-ink-placeholder disabled:cursor-not-allowed disabled:bg-raised-2 disabled:text-ink-2 app:disabled:opacity-disabled',
          inputWidths[width],
          fieldKind(search, props.type),
          INPUT_ROOM[room],
        )}
        {...props}
      />
    );
  }

  return (
    <div
      data-disabled={props.disabled || String(props['aria-disabled']) === 'true' || undefined}
      className={cn(
        'focus-frame flex items-center gap-2',
        FIELD_BOX,
        props.disabled && 'cursor-not-allowed opacity-disabled',
        endContentFlush && 'pe-1',
      )}
    >
      {startContent ? (
        <span className="text-caption text-ink-2 flex shrink-0 items-center whitespace-nowrap tabular-nums">
          {startContent}
        </span>
      ) : null}
      <input
        ref={ref}
        className={cn(
          'placeholder:text-ink-placeholder text-body text-ink min-w-0 flex-1 self-stretch bg-transparent disabled:cursor-not-allowed',
          fieldKind(search, props.type),
        )}
        {...props}
      />
      {endContent ? (
        <span className="text-caption text-ink-2 flex shrink-0 items-center whitespace-nowrap tabular-nums">
          {endContent}
        </span>
      ) : null}
    </div>
  );
}

export function FieldEndButton({
  icon,
  label,
  onClick,
  disabled,
}: Readonly<{
  icon: IconGlyph;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}>) {
  return (
    <IconButton
      icon={icon}
      label={label}
      tooltip={false}
      shape="close"
      box="field-end"
      data-field-end-target=""
      disabled={disabled}
      onClick={onClick}
    />
  );
}
