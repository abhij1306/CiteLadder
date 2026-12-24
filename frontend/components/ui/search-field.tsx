import { useRef, type InputHTMLAttributes } from 'react';
import { Search, X } from '@/lib/icons-shell';

import { Icon } from './icon';
import { FieldEndButton, Input } from './input';
import { Spinner } from './spinner';

type SearchFieldProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'type' | 'value' | 'onChange' | 'size' | 'width' | 'className' | 'style'
> & {
  value: string;
  onValueChange: (value: string) => void;
  pending?: boolean;
  onClear?: () => void;
};

export function SearchField({
  value,
  onValueChange,
  pending = false,
  onClear,
  onKeyDown,
  'aria-label': ariaLabel = 'Search',
  ...props
}: Readonly<SearchFieldProps>) {
  const ref = useRef<HTMLInputElement>(null);

  const clear = () => {
    if (onClear) onClear();
    else onValueChange('');
    ref.current?.focus();
  };

  return (
    <Input
      {...props}
      ref={ref}
      type="search"
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && value) {
          event.preventDefault();
          clear();
        }
        onKeyDown?.(event);
      }}
      aria-label={ariaLabel}
      aria-busy={pending || undefined}
      search
      startContent={pending ? <Spinner /> : <Icon icon={Search} tone="placeholder" />}
      endContent={
        <span className="inline-flex min-h-5 min-w-7 items-center justify-end">
          {value ? (
            <FieldEndButton
              icon={X}
              label="Clear search"
              disabled={props.disabled}
              onClick={clear}
            />
          ) : null}
        </span>
      }
    />
  );
}
