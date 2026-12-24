import type { ComponentPropsWithoutRef, ReactNode, Ref } from 'react';

import { IconButton } from '@/components/ui/button';
import type { IconGlyph } from '@/lib/icons-shell';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

export const FIELD_EDGE =
  'bg-panel border border-transparent site:border-control-line app:shadow-[var(--shadow-field,0_0_transparent)] app:not-disabled:hover:overlay-hover';

export const FIELD_TYPE = cn(textRoleClass('plain'), 'pointer-coarse:text-body-lg');

const CONTROL_FRAME =
  'min-h-control-md w-full rounded-control transition-field duration-fast app:duration-fast';

const FIELD_SHAPE = `${CONTROL_FRAME} px-field-x`;

const ADORNMENT = cn(
  textRoleClass('caption'),
  'flex shrink-0 items-center whitespace-nowrap tabular-nums',
);

export const FIELD_BOX = `${FIELD_EDGE} ${FIELD_TYPE} ${FIELD_SHAPE}`;

const TRIGGER_FACE = 'face border border-transparent';

export const TRIGGER_BOX = `${TRIGGER_FACE} ${textRoleClass('plain')} ${CONTROL_FRAME} px-control-x`;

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
          'placeholder:text-ink-placeholder disabled:cursor-not-allowed site:disabled:bg-raised-2 site:disabled:text-ink-2',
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
        props.disabled && 'cursor-not-allowed site:opacity-disabled',
        endContentFlush && 'pe-1',
      )}
    >
      {startContent ? <span className={ADORNMENT}>{startContent}</span> : null}
      <input
        ref={ref}
        className={cn(
          FIELD_TYPE,
          'placeholder:text-ink-placeholder min-w-0 flex-1 self-stretch bg-transparent disabled:cursor-not-allowed',
          fieldKind(search, props.type),
        )}
        {...props}
      />
      {endContent ? <span className={ADORNMENT}>{endContent}</span> : null}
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
