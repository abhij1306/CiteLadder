import type { ReactNode } from 'react';
import * as RadioGroupPrimitive from '@radix-ui/react-radio-group';

import { cn } from '@/lib/utils';
import './check.css';
import { textRoleClass } from '@/components/ui/text-role';

type RadioOption<T extends string> = {
  value: T;
  label: ReactNode;
  disabled?: boolean;
  description?: ReactNode;
};

const RADIO =
  'press press-mark focus-ring bg-panel border-control-edge data-[state=checked]:bg-primary data-[state=checked]:border-primary data-[state=checked]:ring-panel hit-area target-hit-fine size-check shrink-0 rounded-full border ring-inset data-[state=checked]:ring-4 app:data-[state=checked]:ring-3 disabled:cursor-not-allowed';

const LIST_LAYOUT = {
  list: 'flex flex-col gap-3',
  inline: 'flex flex-row flex-wrap gap-x-6 gap-y-2',
} as const;

export function RadioGroup<T extends string>({
  value,
  onValueChange,
  options,
  ariaLabel,
  variant = 'list',
}: Readonly<{
  value: T;
  onValueChange: (value: T) => void;
  options: readonly RadioOption<T>[];
  ariaLabel: string;
  variant?: 'list' | 'inline';
}>) {
  return (
    <RadioGroupPrimitive.Root
      value={value}
      onValueChange={(next) => {
        const option = options.find((candidate) => candidate.value === next);
        if (option) onValueChange(option.value);
      }}
      aria-label={ariaLabel}
      data-radio-variant={variant}
      className={LIST_LAYOUT[variant]}
    >
      {options.map((option) => (
        <label
          key={option.value}
          className={cn(
            'text-ink inline-flex cursor-pointer items-start gap-2',
            option.disabled && 'cursor-not-allowed opacity-disabled',
          )}
        >
          <RadioGroupPrimitive.Item
            value={option.value}
            disabled={option.disabled}
            data-radio-item=""
            className={cn(RADIO, 'mt-0.5')}
          />
          {radioText(option)}
        </label>
      ))}
    </RadioGroupPrimitive.Root>
  );
}

function radioText<T extends string>(option: RadioOption<T>) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className={textRoleClass('plain')}>{option.label}</span>
      {option.description != null ? (
        <span className={textRoleClass('description')}>{option.description}</span>
      ) : null}
    </span>
  );
}
