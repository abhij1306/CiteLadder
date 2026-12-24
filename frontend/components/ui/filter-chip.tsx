import {
  Fragment,
  useState,
  type ComponentPropsWithoutRef,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';

import {
  OptionText,
  type ChoiceFilter,
  type FilterDefinition,
  type FilterIcon,
  type FilterPages,
} from '@/components/ui/all-filters';
import { Icon } from '@/components/ui/icon';
import { TRIGGER_BOX } from '@/components/ui/input';
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from '@/components/ui/menu';
import { SearchField } from '@/components/ui/search-field';
import { Tooltip } from '@/components/ui/tooltip';
import {
  Bot,
  CalendarDays,
  ChevronDown,
  Folder,
  Globe,
  Tag,
  UserRound,
  type IconGlyph,
} from '@/lib/icons-shell';
import { MEDIA } from '@/lib/breakpoints';
import { useMediaQuery } from '@/lib/use-media-query';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

export function FilterTrigger({
  label,
  value,
  values = [],
  named = false,
  lead,
  iconOnly = false,
  active = false,
  className,
  ref,
  ...props
}: Readonly<
  Omit<ComponentPropsWithoutRef<'button'>, 'children'> & {
    label: string;
    value?: string;
    values?: readonly string[];
    named?: boolean;
    lead?: ReactNode;
    iconOnly?: boolean;
    active?: boolean;
    ref?: Ref<HTMLButtonElement>;
  }
>) {
  const name = value === undefined ? label : `${label}: ${value}`;
  return (
    <Tooltip content={name} describe={false}>
      <button
        ref={ref}
        type="button"
        data-active={active || undefined}
        data-icon-only={iconOnly || undefined}
        aria-label={name}
        className={cn(
          TRIGGER_BOX,
          'focus-input flex w-auto max-w-full min-w-0 shrink-0 items-center text-left',
          'press',
          'disabled:cursor-not-allowed disabled:opacity-disabled',
          iconOnly ? 'gap-1 px-0 pe-control-x' : 'gap-2',
          className,
        )}
        {...props}
      >
        {lead ? (
          <span
            className={cn(
              'flex shrink-0 items-center',
              active ? 'text-ink' : 'text-ink-2',
              iconOnly && 'ps-control-x',
            )}
          >
            {lead}
          </span>
        ) : null}
        {iconOnly || value === undefined ? null : (
          <span
            data-values={(values.length > 0 ? values : [value])
              .map((text) => (named ? `${label}: ${text}` : text))
              .join('\n')}
            className="text-ink grid min-w-0 after:invisible after:h-0 after:max-w-48 after:overflow-hidden after:whitespace-pre after:content-[attr(data-values)]"
          >
            <span className="min-w-0 truncate contain-inline-size">{named ? name : value}</span>
          </span>
        )}
        <Icon icon={ChevronDown} size="flush" tone="placeholder" />
      </button>
    </Tooltip>
  );
}

const GLYPHS: Record<FilterIcon, IconGlyph> = {
  period: CalendarDays,
  engines: Bot,
  market: Globe,
  prompts: Tag,
  topic: Folder,
  persona: UserRound,
};

type EngineOption = ChoiceFilter['groups'][number]['options'][number];

const markOf = (option: EngineOption) => option.markKey ?? option.value;

function restingMarks(filter: ChoiceFilter): readonly EngineOption[] | 'pending' {
  const { measured } = filter;
  const options = filter.groups.flatMap((group) => group.options);
  if (measured === 'loading' || options.length === 1) return 'pending';
  if (measured === null) return [];
  const marked = options.filter(
    ({ value, mark }) => mark && (!measured || measured.includes(value)),
  );
  return [...new Map(marked.map((option) => [markOf(option), option])).values()];
}

function EngineLead({ filter }: Readonly<{ filter: ChoiceFilter }>) {
  const resting = restingMarks(filter);
  const [held, setHeld] = useState<readonly EngineOption[]>([]);
  if (
    filter.isDefault &&
    resting !== 'pending' &&
    resting.map(markOf).join() !== held.map(markOf).join()
  )
    setHeld(resting);
  if (filter.isDefault && resting === 'pending') return <EngineStackPending />;
  const chosen = filter.groups
    .flatMap((group) => group.options)
    .find((option) => option.value === filter.value && option.mark);
  const slots = held.length > 0 || resting === 'pending' ? held : resting;
  const slotted = !chosen || slots.some((option) => markOf(option) === markOf(chosen));
  const shown = slotted ? slots : [chosen, ...slots.slice(1)];
  if (shown.length === 0) return <Icon icon={GLYPHS.engines} size="flush" />;
  return (
    <span className="flex items-center gap-0.5 [&_svg]:size-3.5">
      {shown.map((option) => (
        <span
          key={option.value}
          className={cn(
            'flex',
            chosen && markOf(option) !== markOf(chosen) && 'opacity-disabled grayscale',
          )}
        >
          {option.mark}
        </span>
      ))}
    </span>
  );
}

const PENDING_MARKS = ['first', 'second', 'third'] as const;

function EngineStackPending() {
  return (
    <span aria-hidden className="flex items-center gap-0.5">
      {PENDING_MARKS.map((key) => (
        <span key={key} className="bg-well size-3.5 rounded-full" />
      ))}
    </span>
  );
}

function filterLead(filter: FilterDefinition): ReactNode {
  if (!filter.icon) return null;
  if (filter.icon === 'engines' && filter.kind === 'choice') return <EngineLead filter={filter} />;
  return <Icon icon={GLYPHS[filter.icon]} size="flush" />;
}

const printedValues = (filter: FilterDefinition): readonly string[] =>
  filter.kind === 'choice'
    ? filter.groups.flatMap((group) => group.options.map((option) => option.label))
    : (filter.valueLabels ?? [filter.defaultLabel]);

export function FilterChip({
  filter,
  align = 'start',
  iconOnly = false,
}: Readonly<{ filter: FilterDefinition; align?: 'start' | 'end'; iconOnly?: boolean }>) {
  const phone = useMediaQuery(MEDIA.phone);
  const lead = phone && !iconOnly ? null : filterLead(filter);
  return (
    <Menu>
      <MenuTrigger asChild>
        <FilterTrigger
          label={filter.label}
          named={filter.named}
          value={filter.valueLabel}
          values={printedValues(filter)}
          lead={lead}
          iconOnly={iconOnly && lead !== null}
          active={!filter.isDefault}
          disabled={filter.disabled}
        />
      </MenuTrigger>
      <MenuContent align={align} onFocus={focusFieldOnEntry}>
        <FilterOptions filter={filter} />
      </MenuContent>
    </Menu>
  );
}

const SEARCH_FROM = 10;

function isSearchable(filter: ChoiceFilter): boolean {
  const total = filter.groups.reduce((sum, group) => sum + group.options.length, 0);
  return filter.searchable ?? total > SEARCH_FROM;
}

export function FilterOptions({ filter }: Readonly<{ filter: FilterDefinition }>) {
  return (
    <>
      <MenuLabel>{filter.label}</MenuLabel>
      {filter.kind === 'choice' ? <ChoiceOptions filter={filter} /> : filter.content}
      {filter.isDefault ? null : (
        <>
          <MenuSeparator />
          <MenuItem onSelect={filter.reset}>Reset to {resetTarget(filter.defaultLabel)}</MenuItem>
        </>
      )}
    </>
  );
}

function resetTarget(label: string): string {
  const [first = '', second] = label.split(' ');
  const named = second === undefined || /^[A-Z]/.test(second) || /[A-Z]/.test(first.slice(1));
  return named ? label : `${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}

export function ChoiceOptions({ filter }: Readonly<{ filter: ChoiceFilter }>) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const groups = needle
    ? filter.groups
        .map((group) => ({
          ...group,
          options: group.options.filter((option) => option.label.toLowerCase().includes(needle)),
        }))
        .filter((group) => group.options.length > 0)
    : filter.groups;
  return (
    <>
      {isSearchable(filter) ? (
        <div className="bg-raised z-raised app:px-list-item-x app:pb-2 sticky top-0 pb-1">
          <SearchField
            value={query}
            onValueChange={setQuery}
            aria-label={`Search ${filter.label.toLowerCase()}`}
            placeholder="Search"
            onKeyDown={searchKeys}
          />
        </div>
      ) : null}
      <MenuRadioGroup
        value={filter.value}
        onKeyDown={isSearchable(filter) ? backToSearch : undefined}
      >
        {groups.map((group, index) => (
          <Fragment key={group.label ?? `group-${index}`}>
            {index > 0 ? <MenuSeparator /> : null}
            {group.label ? <MenuLabel>{group.label}</MenuLabel> : null}
            {group.options.map((option) => (
              <MenuRadioItem
                key={option.value}
                value={option.value}
                onSelect={() => filter.onChange(option.value)}
              >
                <span className="flex min-w-0 items-center">
                  {option.mark ? (
                    <OptionText mark={option.mark} label={option.label} detail={option.detail} />
                  ) : (
                    <span className="min-w-0 truncate">{option.label}</span>
                  )}
                  {option.value === filter.defaultValue ? <DefaultHint /> : null}
                </span>
              </MenuRadioItem>
            ))}
          </Fragment>
        ))}
      </MenuRadioGroup>
      {groups.length === 0 ? (
        <p className={cn(textRoleClass('description'), 'app:px-list-item-x px-2 py-2')}>
          No matches
        </p>
      ) : null}
      {filter.pages ? <PageSteps pages={filter.pages} /> : null}
    </>
  );
}

function PageSteps({ pages }: Readonly<{ pages: FilterPages }>) {
  if (!pages.canPrev && !pages.canNext) return null;
  const step = (move: () => void) => (event: Event) => {
    event.preventDefault();
    move();
  };
  return (
    <>
      <MenuSeparator />
      <MenuItem disabled={!pages.canPrev} onSelect={step(pages.onPrev)}>
        {pages.previousLabel}
      </MenuItem>
      <MenuItem disabled={!pages.canNext} onSelect={step(pages.onNext)}>
        {pages.nextLabel}
      </MenuItem>
    </>
  );
}

export function DefaultHint() {
  return (
    <span
      aria-hidden
      data-hint="Default"
      className={cn(
        textRoleClass('caption'),
        'ms-auto shrink-0 ps-4 after:content-[attr(data-hint)]',
      )}
    />
  );
}

export const fieldRaisesKeyboard = () => globalThis.matchMedia?.(MEDIA.coarse).matches ?? false;

export function focusFieldOnEntry(event: FocusEvent<HTMLDivElement>) {
  if (event.target !== event.currentTarget) return;
  if (fieldRaisesKeyboard()) return;
  const input = event.currentTarget.querySelector('input');
  if (input) queueMicrotask(() => input.focus());
}

export function menuFieldKeys(event: KeyboardEvent<HTMLInputElement>): boolean {
  if (event.key === 'Escape' || event.key === 'Tab') return false;
  if (event.key === 'ArrowLeft' && event.currentTarget.value === '') return false;
  event.stopPropagation();
  return true;
}

function backToSearch(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'ArrowUp') return;
  const first = event.currentTarget.querySelector('[role="menuitemradio"]');
  if (event.target !== first) return;
  event.preventDefault();
  event.currentTarget.closest('[role="menu"]')?.querySelector('input')?.focus();
}

function searchKeys(event: KeyboardEvent<HTMLInputElement>) {
  if (!menuFieldKeys(event) || event.key !== 'ArrowDown') return;
  event.preventDefault();
  const menu = event.currentTarget.closest('[role="menu"]');
  const first = menu?.querySelector<HTMLElement>('[role="menuitemradio"]');
  first?.focus();
}
