import type { ComponentPropsWithoutRef } from 'react';

import { IconButton } from '@/components/ui/button';
import { FIELD_TYPE, NUMBER_FIELD } from '@/components/ui/input';
import { Minus, Plus, type IconGlyph } from '@/lib/icons';
import { cn } from '@/lib/utils';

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
    <IconButton
      icon={icon}
      label={label}
      disabled={disabled}
      onClick={onClick}
      box="joined"
      tooltip={false}
    />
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
      className="focus-frame border-control-line bg-panel rounded-control min-h-control-md box-content inline-flex w-fit items-stretch overflow-hidden border"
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
          FIELD_TYPE,
          'border-rule w-12 min-w-0 grow border-x bg-transparent text-center tabular-nums outline-none disabled:cursor-not-allowed',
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
