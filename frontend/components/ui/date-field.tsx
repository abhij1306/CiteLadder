import * as DropdownPrimitive from '@radix-ui/react-dropdown-menu';
import { useId, useState } from 'react';

import { Calendar } from '@/components/ui/calendar';
import { fieldLabelId } from '@/components/ui/field';
import { FIELD_BOX, FIELD_TYPE } from '@/components/ui/input';
import { MENU_PANEL } from '@/components/ui/menu';
import { CalendarDays } from '@/lib/icons';
import { cn } from '@/lib/utils';
import { IconButton } from '@/components/ui/button';

export function DateField({
  value,
  onChange,
  min,
  max,
  id,
  'aria-describedby': describedBy,
  'aria-invalid': ariaInvalid,
  invalid = false,
  disabled = false,
}: Readonly<{
  value: string;
  onChange: (iso: string) => void;
  min?: string;
  max?: string;
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
  invalid?: boolean;
  disabled?: boolean;
}>) {
  const [open, setOpen] = useState(false);
  const labelId = fieldLabelId(id);
  const openId = useId();
  const isInvalid = invalid || ariaInvalid === true;
  return (
    <div
      data-disabled={disabled || undefined}
      className={cn(
        'focus-frame flex items-center gap-2 pe-1',
        FIELD_BOX,
        disabled && 'cursor-not-allowed site:opacity-disabled',
      )}
    >
      <input
        id={id}
        type="text"
        inputMode="numeric"
        placeholder="YYYY-MM-DD"
        aria-describedby={describedBy}
        aria-invalid={isInvalid || undefined}
        disabled={disabled}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className={cn(
          FIELD_TYPE,
          'placeholder:text-ink-placeholder min-w-0 flex-1 self-stretch bg-transparent tabular-nums disabled:cursor-not-allowed',
        )}
      />
      <DropdownPrimitive.Root open={open} onOpenChange={setOpen}>
        <DropdownPrimitive.Trigger asChild>
          <IconButton
            icon={CalendarDays}
            label="Open calendar"
            tooltip={false}
            shape="close"
            box="fixed"
            aria-labelledby={`${labelId} ${openId}`}
            disabled={disabled}
          />
        </DropdownPrimitive.Trigger>
        <span id={openId} hidden>
          open calendar
        </span>
        <DropdownPrimitive.Portal>
          <DropdownPrimitive.Content
            align="end"
            sideOffset={6}
            collisionPadding={8}
            className={cn(MENU_PANEL, 'p-2')}
          >
            <Calendar
              value={value}
              min={min}
              max={max}
              labelledBy={labelId}
              onSelect={(iso) => {
                onChange(iso);
                setOpen(false);
              }}
            />
          </DropdownPrimitive.Content>
        </DropdownPrimitive.Portal>
      </DropdownPrimitive.Root>
    </div>
  );
}
