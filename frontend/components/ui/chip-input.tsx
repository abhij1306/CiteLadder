import { useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';

import { FieldCount } from '@/components/ui/field';
import { IconButton } from '@/components/ui/button';
import { FIELD_EDGE, FIELD_TYPE } from '@/components/ui/input';
import { Check, X } from '@/lib/icons';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

export type ChipItem = Readonly<{ value: string; suggested?: boolean }>;

const sameValue = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function appended(items: readonly ChipItem[], values: readonly string[], max?: number) {
  const next = [...items];
  for (const raw of values) {
    const value = raw.trim();
    if (!value || next.some((item) => sameValue(item.value, value))) continue;
    if (max !== undefined && next.length >= max) break;
    next.push({ value });
  }
  return next;
}

const SEPARATORS = {
  line: { keys: ['Enter'], split: /[\n\r]+/ },
  comma: { keys: ['Enter', ','], split: /[\n\r,]+/ },
} satisfies Record<string, { keys: readonly string[]; split: RegExp }>;

export function ValuesInput({
  label,
  items,
  onChange,
  onAccept,
  max,
  disabled,
  placeholder,
  separates = 'line',
  variant = 'field',
}: Readonly<{
  label: string;
  items: readonly ChipItem[];
  onChange: (items: ChipItem[]) => void;
  onAccept?: () => void;
  max?: number;
  disabled?: boolean;
  placeholder?: string;
  separates?: keyof typeof SEPARATORS;
  variant?: 'field' | 'cell';
}>) {
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState('');
  const full = max !== undefined && items.length >= max;
  const separator = SEPARATORS[separates];

  const add = () => {
    const next = appended(items, [pending], max);
    if (next.length === items.length) return;
    onChange(next);
    setPending('');
  };
  const removers = () => [
    ...(box.current?.querySelectorAll<HTMLButtonElement>('[data-token-remove]') ?? []),
  ];
  const removeAt = (index: number) => {
    onChange(items.filter((_, position) => position !== index));
    const before = removers()[index - 1];
    if (before) before.focus();
    else field.current?.focus();
  };
  const onFieldKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (separator.keys.includes(event.key)) {
      event.preventDefault();
      add();
    } else if (event.key === 'Backspace' && pending === '' && items.length) {
      event.preventDefault();
      onChange(items.slice(0, -1));
    } else if (event.key === 'ArrowLeft' && event.currentTarget.selectionStart === 0) {
      const last = removers().at(-1);
      if (last) {
        event.preventDefault();
        last.focus();
      }
    }
  };
  const onTokenKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const all = removers();
    if (event.key === 'ArrowLeft') all[index - 1]?.focus();
    else if (event.key === 'ArrowRight') (all[index + 1] ?? field.current)?.focus();
    else if (event.key === 'Backspace' || event.key === 'Delete') removeAt(index);
    else return;
    event.preventDefault();
  };
  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const parts = event.clipboardData.getData('text').split(separator.split);
    if (parts.length < 2) return;
    event.preventDefault();
    onChange(appended(items, [pending, ...parts], max));
    setPending('');
  };
  const accepting = onAccept !== undefined && items.some((item) => item.suggested);

  return (
    <div
      ref={box}
      data-disabled={disabled || undefined}
      className={boxClasses({ variant, accepting, disabled })}
    >
      {items.length ? (
        <ul aria-label={label} className="contents">
          {items.map((item, index) => (
            <Token
              key={item.value}
              item={item}
              disabled={disabled}
              onRemove={() => removeAt(index)}
              onKeyDown={(event) => onTokenKey(event, index)}
            />
          ))}
        </ul>
      ) : null}
      <input
        ref={field}
        aria-label={`Add to ${label}`}
        value={pending}
        placeholder={items.length ? undefined : placeholder}
        disabled={disabled || full}
        onChange={(event) => setPending(event.target.value)}
        onBlur={add}
        onKeyDown={onFieldKey}
        onPaste={onPaste}
        className={cn(
          FIELD_TYPE,
          'placeholder:text-ink-placeholder min-h-6 w-8 min-w-8 flex-1 bg-transparent px-1 disabled:cursor-not-allowed',
        )}
      />
      {accepting ? <AcceptTick label={label} disabled={disabled} onAccept={onAccept} /> : null}
    </div>
  );
}

function boxClasses({
  variant,
  accepting,
  disabled,
}: Readonly<{ variant: 'field' | 'cell'; accepting: boolean; disabled?: boolean }>) {
  return cn(
    'focus-frame relative flex w-full min-w-0 cursor-text flex-wrap items-center gap-1.5 rounded-control px-1 py-0.5 transition-edge',
    accepting && 'pe-8',
    variant === 'field'
      ? cn('min-h-control-md', FIELD_EDGE)
      : 'min-h-control-md app:shadow-[var(--shadow-field,0_0_transparent)] column-split:shadow-none border border-transparent hover:overlay-hover',
    disabled && 'cursor-not-allowed site:opacity-disabled',
  );
}

function Token({
  item,
  disabled,
  onRemove,
  onKeyDown,
}: Readonly<{
  item: ChipItem;
  disabled?: boolean;
  onRemove: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}>) {
  return (
    <li
      className={cn(
        textRoleClass('plain'),
        'group/token rounded-mark relative inline-flex h-6 max-w-full items-center gap-1 px-1.5 pointer-coarse:pe-1 whitespace-nowrap',
        item.suggested ? 'bg-panel border-control-line border border-dashed' : 'bg-state-selected',
      )}
    >
      <span
        className={cn(
          'min-w-0 truncate',
          !disabled &&
            'pointer-fine:group-focus-within/token:fade-tail pointer-fine:group-hover/token:fade-tail',
        )}
        title={item.value}
      >
        {item.value}
        {item.suggested ? <span className="sr-only"> (suggested)</span> : null}
      </span>
      <IconButton
        icon={X}
        label={`Remove ${item.value}`}
        tooltip={false}
        shape="close"
        box="reveal"
        data-token-remove=""
        tabIndex={-1}
        disabled={disabled}
        onClick={onRemove}
        onKeyDown={onKeyDown}
      />
    </li>
  );
}

function AcceptTick({
  label,
  disabled,
  onAccept,
}: Readonly<{ label: string; disabled?: boolean; onAccept?: () => void }>) {
  return (
    <IconButton
      icon={Check}
      label={`Accept ${label}`}
      tooltip={false}
      shape="close"
      box="field-corner"
      disabled={disabled}
      onClick={onAccept}
    />
  );
}

export function ChipInput({
  label,
  max,
  ...input
}: Readonly<Omit<Parameters<typeof ValuesInput>[0], 'variant' | 'separates'>>) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className={cn(textRoleClass('plain'), 'mb-2')}>{label}</legend>
      <ValuesInput label={label} max={max} {...input} />
      {max !== undefined ? <FieldCount used={input.items.length} max={max} /> : null}
    </fieldset>
  );
}
