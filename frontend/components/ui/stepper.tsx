import type { ComponentPropsWithoutRef } from 'react';

import { Icon } from '@/components/ui/icon';
import { NUMBER_FIELD } from '@/components/ui/input';
import { Minus, Plus, type IconGlyph } from '@/lib/icons';
import { cn } from '@/lib/utils';

const STEP_BUTTON =
  'focus-ring grid w-control-md shrink-0 place-items-center self-stretch text-ink-2 transition-colors not-disabled:hover:overlay-hover not-disabled:hover:text-ink disabled:cursor-not-allowed disabled:opacity-disabled';

export function stepValue({
  value,
  delta,
  min,
  max,
}: Readonly<{ value: number | string; delta: number; min: number; max?: number }>): number {
  const current = Number(value);
  const base = value !== '' && Number.isFinite(current) ? Math.round(current) : min;
  return Math.min(max ?? Number.POSITIVE_INFINITY, Math.max(min, base + delta));
}

function StepButton({
  icon,
  label,
  disabled,
  onClick,
}: Readonly<{ icon: IconGlyph; label: string; disabled: boolean; onClick: () => void }>) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={STEP_BUTTON}
    >
      <Icon icon={icon} />
    </button>
  );
}

export function Stepper({
  value,
  onValueChange,
  min,
  max,
  decreaseLabel,
  increaseLabel,
  disabled = false,
  ...props
}: Readonly<
  Omit<
    ComponentPropsWithoutRef<'input'>,
    'type' | 'value' | 'onChange' | 'min' | 'max' | 'className' | 'style' | 'size' | 'width'
  > & {
    value: number | string;
    onValueChange: (value: string) => void;
    min: number;
    max?: number;
    decreaseLabel: string;
    increaseLabel: string;
  }
>) {
  const step = (delta: number) => onValueChange(String(stepValue({ value, delta, min, max })));
  const current = Number(value);
  return (
    <div
      data-disabled={disabled || undefined}
      className={cn(
        'focus-frame border-control-line bg-panel rounded-control min-h-control-md inline-flex w-fit items-stretch overflow-hidden border',
        disabled && 'opacity-disabled',
      )}
    >
      <StepButton
        icon={Minus}
        label={decreaseLabel}
        disabled={disabled || current <= min}
        onClick={() => step(-1)}
      />
      <input
        {...props}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        value={value}
        disabled={disabled}
        onChange={(event) => onValueChange(event.target.value)}
        className={cn(
          'border-rule text-body text-ink w-12 min-w-0 grow border-x bg-transparent text-center tabular-nums outline-none disabled:cursor-not-allowed',
          NUMBER_FIELD,
        )}
      />
      <StepButton
        icon={Plus}
        label={increaseLabel}
        disabled={disabled || (max !== undefined && current >= max)}
        onClick={() => step(1)}
      />
    </div>
  );
}
