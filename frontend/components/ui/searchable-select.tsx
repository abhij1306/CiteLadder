import { useId, useRef, useState, type ReactNode } from 'react';
import * as PopoverPrimitive from '@radix-ui/react-popover';

import { fieldLabelId } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import type { ControlName } from '@/components/ui/select';
import { MENU_PANEL, menuItemClasses } from '@/components/ui/menu';
import { textRoleClass } from '@/components/ui/text-role';
import { ChevronDown } from '@/lib/icons';
import { cn } from '@/lib/utils';

export type SearchableSelectOption = { value: string; label: string; detail?: string };

type SelectOptionRenderer = (option: SearchableSelectOption) => ReactNode;

const labelledBy = ({ ariaLabel, id }: Readonly<{ ariaLabel?: string; id?: string }>) =>
  ariaLabel === undefined && id ? fieldLabelId(id) : undefined;

export function SearchableSelect({
  id,
  ariaLabel,
  value,
  options,
  placeholder,
  disabled,
  onBlur,
  onSearchChange,
  onChange,
  renderLeading,
  renderOptionEnd,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  'aria-required': ariaRequired,
}: Readonly<
  ControlName & {
    value: string;
    options: readonly SearchableSelectOption[];
    placeholder?: string;
    disabled?: boolean;
    onBlur?: () => void;
    onSearchChange?: (query: string) => void;
    onChange: (value: string) => void;
    renderLeading?: SelectOptionRenderer;
    renderOptionEnd?: SelectOptionRenderer;
    'aria-describedby'?: string;
    'aria-invalid'?: boolean;
    'aria-required'?: boolean;
  }
>) {
  const listId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [highlight, setHighlight] = useState(0);

  const selected = options.find((option) => option.value === value);
  const text = inputText(query, selected?.label, value);
  const needle = (query ?? '').trim().toLowerCase();
  const filtered = needle ? options.filter((option) => matches(option, needle)) : options;
  const showList = open && filtered.length > 0;
  const activeIndex = Math.min(highlight, filtered.length - 1);
  const activeOption = filtered[activeIndex];

  const commit = (option: SearchableSelectOption) => {
    onChange(option.value);
    setQuery(null);
    setOpen(false);
  };

  const close = ({ blurred = false }: { blurred?: boolean } = {}) => {
    if (blurred && query !== null) {
      const exact = exactOption(options, query);
      if (exact) {
        commit(exact);
        onBlur?.();
        return;
      }
    }
    setOpen(false);
    setQuery(null);
    if (blurred) onBlur?.();
  };

  return (
    <PopoverPrimitive.Root open={showList}>
      <PopoverPrimitive.Anchor asChild>
        <div ref={containerRef} className="relative">
          <ChevronDown
            aria-hidden
            className="text-ink-2 z-base pointer-events-none absolute top-1/2 right-3 size-3.5 -translate-y-1/2"
          />
          {renderLeading && selected ? (
            <span className="z-base pointer-events-none absolute top-1/2 left-3 -translate-y-1/2">
              {renderLeading(selected)}
            </span>
          ) : null}
          <Input
            id={id}
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
            role="combobox"
            aria-label={ariaLabel}
            aria-controls={listId}
            aria-expanded={showList}
            aria-autocomplete="list"
            aria-activedescendant={
              showList && activeOption ? `${listId}-${activeIndex}` : undefined
            }
            aria-describedby={ariaDescribedBy}
            aria-invalid={ariaInvalid}
            aria-required={ariaRequired}
            autoComplete="off"
            value={text}
            disabled={disabled}
            placeholder={placeholder}
            room={renderLeading && selected ? 'both' : 'end'}
            onFocus={() => {
              setOpen(true);
              setQuery('');
              setHighlight(0);
            }}
            onChange={(event) => {
              const nextQuery = event.target.value;
              setQuery(nextQuery);
              onSearchChange?.(nextQuery);
              setOpen(true);
              setHighlight(0);
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                setOpen(true);
                setHighlight((current) => Math.min(current + 1, filtered.length - 1));
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                setOpen(true);
                setHighlight((current) => Math.max(current - 1, 0));
              } else if (event.key === 'Enter') {
                if (open && activeOption) {
                  event.preventDefault();
                  commit(activeOption);
                }
              } else if (event.key === 'Escape') {
                close();
              }
            }}
            onBlur={(event) => {
              if (!containerRef.current?.contains(event.relatedTarget)) close({ blurred: true });
            }}
          />
        </div>
      </PopoverPrimitive.Anchor>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          asChild
          align="start"
          sideOffset={4}
          collisionPadding={8}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <ul
            id={listId}
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role, jsx-a11y/no-noninteractive-element-to-interactive-role
            role="listbox"
            aria-label={ariaLabel}
            aria-labelledby={labelledBy({ ariaLabel, id })}
            data-open="true"
            className={cn(
              MENU_PANEL,
              'max-h-[min(18.5rem,var(--radix-popover-content-available-height))] w-(--radix-popover-trigger-width) min-w-60 overflow-auto popup-from-top',
            )}
          >
            {filtered.map((option, index) => (
              <li key={option.value} role="none">
                <button
                  type="button"
                  id={`${listId}-${index}`}
                  // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
                  role="option"
                  tabIndex={-1}
                  aria-selected={option.value === value}
                  className={menuItemClasses({
                    className: cn(
                      'grid h-auto w-full gap-x-3 py-1.5 text-left',
                      optionGridClass(Boolean(renderLeading), Boolean(renderOptionEnd)),
                      index === activeIndex && 'not-aria-selected:overlay-hover',
                    ),
                  })}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => commit(option)}
                  onMouseEnter={() => setHighlight(index)}
                >
                  {renderLeading ? renderLeading(option) : null}
                  <span className="grid min-w-0 gap-0.5">
                    <span className="truncate">{option.label}</span>
                    {option.detail ? (
                      <span className={cn(textRoleClass('caption'), 'truncate')}>
                        {option.detail}
                      </span>
                    ) : null}
                  </span>
                  {renderOptionEnd ? renderOptionEnd(option) : null}
                </button>
              </li>
            ))}
          </ul>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

function matches(option: SearchableSelectOption, needle: string) {
  return `${option.label} ${option.value} ${option.detail ?? ''}`.toLowerCase().includes(needle);
}

function exactOption(options: readonly SearchableSelectOption[], query: string) {
  const needle = query.trim().toLowerCase();
  return options.find(
    (option) => option.label.toLowerCase() === needle || option.value.toLowerCase() === needle,
  );
}

function optionGridClass(hasLeading: boolean, hasEnd: boolean) {
  if (hasLeading && hasEnd) return 'grid-cols-lead-body-end';
  if (hasLeading) return 'grid-cols-[auto_minmax(0,1fr)]';
  if (hasEnd) return 'grid-cols-[minmax(0,1fr)_auto]';
  return 'grid-cols-1';
}

function inputText(query: string | null, selectedLabel: string | undefined, value: string) {
  return query ?? (selectedLabel || value);
}
