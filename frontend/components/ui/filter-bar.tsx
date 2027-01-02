import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import type { FilterDefinition } from '@/components/ui/all-filters';
import { Button } from '@/components/ui/button';
import {
  FilterChip,
  FilterOptions,
  FilterTrigger,
  fieldRaisesKeyboard,
  focusFieldOnEntry,
} from '@/components/ui/filter-chip';
import { Icon } from '@/components/ui/icon';
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
} from '@/components/ui/menu';
import { ACTIONS_MIN_W } from '@/components/ui/section';
import { ControlCount } from '@/components/ui/tabs';
import { PageFilterBandContext, PageTabEnd } from '@/components/templates/page-tab-end';
import { ChevronLeft, ListFilter } from '@/lib/icons-shell';
import { MEDIA } from '@/lib/breakpoints';
import { batchUrlWrites } from '@/lib/navigation/url-state';
import { useMediaQuery } from '@/lib/use-media-query';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

export type TableToolbarProps = Readonly<{
  view?: ReactNode;
  search?: ReactNode;
  filters?: readonly FilterDefinition[];
  status?: ReactNode;
  actions?: ReactNode;
}>;

export type FilterBarProps = Omit<TableToolbarProps, 'search'>;

function inlineOrder(filters: readonly FilterDefinition[]): readonly FilterDefinition[] {
  const inline = filters.filter((filter) => !filter.inFilters);
  return [...inline.filter((filter) => filter.icon), ...inline.filter((filter) => !filter.icon)];
}

function endValues(
  filters: readonly FilterDefinition[],
  folded: readonly FilterDefinition[],
): string | undefined {
  const icons = filters.filter((filter) => filter.icon);
  const period = icons.find((filter) => filter.icon === 'period');
  const set = icons.filter((filter) => filter !== period && !filter.isDefault);
  const window = period?.isDefault ? (period.windowLabel ?? period.valueLabel) : period?.valueLabel;
  const values = [window, ...set.map((filter) => filter.valueLabel)].filter(Boolean);
  if (values.length === 0) return undefined;
  return [...values, ...folded.map((filter) => filter.valueLabel)].join(' · ');
}

export function FilterBar({ view, filters = [], status, actions }: FilterBarProps) {
  const afterView = Boolean(view);
  return (
    <fieldset
      data-filter-bar=""
      aria-label="Filters"
      className="min-h-control-md flex w-full min-w-0 flex-wrap items-center gap-2"
    >
      <ViewSlot view={view} align="start" />
      <div
        className={cn(
          'flex min-w-0 flex-wrap items-center gap-2',
          view ? 'phone:justify-start grow basis-0 justify-end' : 'contents',
          view && ACTIONS_MIN_W,
        )}
      >
        {filters.length > 0 ? (
          <ChipGroup filters={filters} end={afterView} inBar>
            {(values) => <StripMeta values={values} status={status} afterView={afterView} />}
          </ChipGroup>
        ) : (
          <StripMeta status={status} afterView={afterView} />
        )}
        {actions ? (
          <div className="phone:ms-0 phone:justify-start ms-auto flex max-w-full min-w-0 shrink-0 flex-wrap items-center justify-end gap-2">
            {actions}
          </div>
        ) : null}
      </div>
    </fieldset>
  );
}

export function HeadControls({ view, filters = [], status, actions }: FilterBarProps) {
  return (
    <>
      {filters.length > 0 ? <ChipGroup filters={filters} end /> : null}
      <ViewSlot view={view} />
      {status === undefined ? null : <StatusLine status={status} />}
      {actions}
    </>
  );
}

type MenuAlign = 'start' | 'end';

const ChoiceAlignContext = createContext<MenuAlign>('end');

function ViewSlot({ view, align = 'end' }: Readonly<{ view: ReactNode; align?: MenuAlign }>) {
  return view ? (
    <div className="flex max-w-full min-w-0 shrink-0 flex-wrap items-center gap-2">
      <ChoiceAlignContext value={align}>{view}</ChoiceAlignContext>
    </div>
  ) : null;
}

function StatusLine({ status }: Readonly<{ status: ReactNode }>) {
  return (
    <output
      aria-live="polite"
      className={cn(
        textRoleClass('caption'),
        'block min-w-0 shrink truncate *:not-first:ms-2 empty:hidden',
      )}
    >
      {status}
    </output>
  );
}

export const hasHeadControls = ({ view, filters, status, actions }: FilterBarProps) =>
  Boolean(view || filters?.length || status !== undefined || actions);

function ChipGroup({
  filters,
  end = false,
  inBar = false,
  children,
}: Readonly<{
  filters: readonly FilterDefinition[];
  end?: boolean;
  inBar?: boolean;
  children?: (values: string | undefined) => ReactNode;
}>) {
  const grouped = filters.filter((filter) => filter.inFilters);
  const pinned = grouped.length > 1 ? grouped : [];
  const lone = pinned.length > 0 ? [] : grouped;
  const inline = inlineOrder(filters);
  const { ref, kept, measured } = useKeptFilters(inline, pinned.length > 0);
  const chips = inline.slice(0, kept);
  const menu = [...inline.slice(kept), ...pinned];
  const [soloMenu] = menu.length === 1 ? menu : [];
  const set = filters.filter((filter) => !filter.isDefault);
  const folded = menu.filter(
    (filter) => set.includes(filter) && filter !== soloMenu && !filter.icon,
  );
  const align = end ? 'end' : 'start';
  const oneRow = measured && (kept > 0 || soloMenu !== undefined);
  const isIcon = (filter: FilterDefinition) => inBar && filter.icon !== undefined;
  const slotFit = (shrinks: boolean) =>
    oneRow && shrinks ? 'phone:shrink-0 min-w-20' : 'min-w-0 shrink-0';
  const shrinksWhenSet = (filter?: FilterDefinition) =>
    filter !== undefined && !filter.isDefault && !isIcon(filter);
  return (
    <>
      <div
        ref={ref}
        data-filter-chips=""
        onFocus={({ target }) => {
          if (target.matches(':focus-visible'))
            target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        }}
        className={cn(
          'phone:flex-nowrap phone:overflow-x-auto phone:contain-inline-size phone:-m-1 phone:p-1 desktop:min-w-[min(100%,13rem)] flex min-w-[min(100%,16rem)] grow basis-0 items-center gap-2',
          oneRow ? 'flex-nowrap' : 'flex-wrap',
          end && 'phone:justify-start justify-end',
        )}
      >
        {chips.map((filter) => (
          <div
            key={filter.id}
            data-filter-slot={filter.id}
            data-rest={filter.isDefault || undefined}
            className={cn('flex', slotFit(shrinksWhenSet(filter)))}
          >
            <FilterChip filter={filter} align={align} iconOnly={inBar} />
          </div>
        ))}
        {menu.length > 0 ? (
          <div
            data-filter-menu=""
            data-filter-solo={soloMenu ? '' : undefined}
            className={cn('flex', slotFit(shrinksWhenSet(soloMenu)))}
          >
            <FilterControls filters={menu} align={align} iconOnly={inBar} />
          </div>
        ) : null}
        {lone.map((filter) => (
          <div key={filter.id} data-filter-lone="" className={cn('flex', slotFit(!isIcon(filter)))}>
            <FilterChip filter={filter} align={align} iconOnly={inBar} />
          </div>
        ))}
        <ClearFilters set={set} end={end} />
      </div>
      {children?.(endValues(filters, folded))}
    </>
  );
}

function ClearFilters({ set, end }: Readonly<{ set: readonly FilterDefinition[]; end: boolean }>) {
  if (set.length === 0) return null;
  return (
    <div className={cn('-mx-2 flex shrink-0', end && 'phone:order-none order-first')}>
      <Button
        variant="quiet"
        onClick={() =>
          batchUrlWrites(() => {
            for (const filter of set) filter.reset();
          })
        }
      >
        Clear
      </Button>
    </div>
  );
}

function StripMeta({
  values,
  status,
  afterView,
}: Readonly<{ values?: string; status: ReactNode; afterView: boolean }>) {
  const inBand = useContext(PageFilterBandContext);
  const phone = useMediaQuery(MEDIA.phone);
  if (!values && status === undefined) return null;
  const content = (
    <>
      {values ? (
        <span title={values} className={cn(textRoleClass('caption'), 'min-w-0 shrink truncate')}>
          {values}
          {status ? ' ·' : null}
        </span>
      ) : null}
      {status === undefined ? null : <StatusLine status={status} />}
    </>
  );
  const hidden = 'has-[>output:empty]:not-has-[>span]:hidden';
  const row = (
    <div
      className={cn(
        afterView ? 'rail:-order-1 rail:grow rail:basis-0' : 'rail:ms-auto rail:max-w-1/2',
        values &&
          'phone:basis-full phone:shrink phone:justify-start rail:basis-1/3 basis-1/4 shrink-0 justify-end',
        'rail:justify-end rail:overflow-hidden flex min-w-0 items-center gap-1 whitespace-nowrap',
        hidden,
      )}
    >
      {content}
    </div>
  );
  if (!inBand || (phone && values)) return row;
  return (
    <PageTabEnd fallback={row}>
      <div className={cn('flex min-w-0 items-center gap-1', hidden)}>{content}</div>
    </PageTabEnd>
  );
}

export function FilterControls({
  filters,
  align = 'start',
  iconOnly = false,
}: Readonly<{ filters: readonly FilterDefinition[]; align?: MenuAlign; iconOnly?: boolean }>) {
  const [only, ...rest] = filters;
  if (!only) return null;
  if (rest.length > 0) return <AllFiltersMenu filters={filters} align={align} />;
  return <FilterChip filter={only} align={align} iconOnly={iconOnly} />;
}

export function FilterChoice<T extends string>({
  label,
  value,
  defaultValue,
  options,
  onChange,
}: Readonly<{
  label: string;
  value: T;
  defaultValue?: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}>) {
  const align = useContext(ChoiceAlignContext);
  const labelOf = (key?: T) => options.find((option) => option.value === key)?.label;
  return (
    <Menu>
      <MenuTrigger asChild>
        <FilterTrigger
          label={label}
          value={labelOf(value) ?? label}
          active={defaultValue !== undefined && value !== defaultValue}
          className="max-w-max shrink grow basis-28"
        />
      </MenuTrigger>
      <MenuContent align={align}>
        <MenuLabel>{label}</MenuLabel>
        <MenuRadioGroup value={value}>
          {options.map((option) => (
            <MenuRadioItem
              key={option.value}
              value={option.value}
              onSelect={() => onChange(option.value)}
            >
              {option.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}

const ALL_FILTERS = 'All filters';

export function AllFiltersMenu({
  filters,
  align = 'start',
}: Readonly<{ filters: readonly FilterDefinition[]; align?: MenuAlign }>) {
  const narrow = useMediaQuery(MEDIA.narrow);
  if (filters.length === 0) return null;
  const active = filters.filter((filter) => !filter.isDefault).length;
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button
          variant="secondary"
          data-active={active > 0 || undefined}
          aria-label={active > 0 ? `${ALL_FILTERS} (${active})` : ALL_FILTERS}
        >
          <Icon icon={ListFilter} />
          <span>
            {ALL_FILTERS}
            {active > 0 ? <ControlCount count={active} /> : null}
          </span>
        </Button>
      </MenuTrigger>
      <MenuContent align={align}>
        {narrow ? (
          <DrillInFilters filters={filters} />
        ) : (
          filters.map((filter) => (
            <MenuSub key={filter.id}>
              <MenuSubTrigger value={filter.valueLabel} disabled={filter.disabled}>
                {filter.label}
              </MenuSubTrigger>
              <MenuSubContent onFocus={focusFieldOnEntry}>
                <FilterOptions filter={filter} />
              </MenuSubContent>
            </MenuSub>
          ))
        )}
      </MenuContent>
    </Menu>
  );
}

function DrillInFilters({ filters }: Readonly<{ filters: readonly FilterDefinition[] }>) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const open = filters.find((filter) => filter.id === openId);
  useEffect(() => {
    const root = panel.current;
    if (!root) return;
    const entry = fieldRaisesKeyboard()
      ? (root.querySelector<HTMLElement>('[role="menuitemradio"]') ??
        root.querySelector<HTMLElement>('[role="menuitem"]'))
      : root.querySelector<HTMLElement>('input, [role="menuitemradio"]');
    const target = open
      ? entry
      : root.querySelector<HTMLElement>(`[data-filter-id="${returnTo ?? ''}"]`);
    target?.focus();
  }, [open, returnTo]);
  if (!open) {
    return (
      <div ref={panel} className="contents">
        {filters.map((filter) => (
          <MenuItem
            key={filter.id}
            data-filter-id={filter.id}
            aria-label={`${filter.label}: ${filter.valueLabel}`}
            value={filter.valueLabel}
            disabled={filter.disabled}
            onSelect={(event) => {
              event.preventDefault();
              setOpenId(filter.id);
            }}
          >
            {filter.label}
          </MenuItem>
        ))}
      </div>
    );
  }
  return (
    <div ref={panel} className="contents">
      <MenuItem
        icon={<ChevronLeft />}
        onSelect={(event) => {
          event.preventDefault();
          setReturnTo(open.id);
          setOpenId(null);
        }}
      >
        {ALL_FILTERS}
      </MenuItem>
      <MenuSeparator />
      <FilterOptions filter={open} />
    </div>
  );
}

type FilterFit = Readonly<{
  widths: readonly number[];
  available: number;
  gap: number;
  trailing: number;
  menu: number;
  menuAlways: boolean;
}>;

function spanOf(widths: readonly number[], gap: number): number {
  const parts = widths.filter((width) => width > 0);
  return parts.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, parts.length - 1);
}

export function keptFilterCount({
  widths,
  available,
  gap,
  trailing,
  menu,
  menuAlways,
}: FilterFit): number {
  if (available <= 0) return widths.length;
  const menuSpan = (count: number) => {
    const rest = widths.length - count;
    if (menuAlways) return menu;
    if (rest === 1) return widths[count] ?? menu;
    return rest > 1 ? menu : 0;
  };
  const span = (count: number) =>
    spanOf([...widths.slice(0, count), menuSpan(count), trailing], gap);
  for (let count = widths.length; count > 0; count -= 1) if (span(count) <= available) return count;
  return 0;
}

const CHIP_GAP = 8;
const MENU_FALLBACK = 96;
const CLEAR_ROOM = 56;
const COUNT_ROOM = 24;
const TEXT_MIN = 80;

function contentWidth(node: HTMLElement): number {
  const style = getComputedStyle(node);
  return (
    node.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight)
  );
}

function useKeptFilters(filters: readonly Readonly<{ id: string }>[], menuAlways: boolean) {
  const phone = useMediaQuery(MEDIA.phone);
  const ref = useRef<HTMLDivElement>(null);
  const restWidths = useRef(new Map<string, number>());
  const menu = useRef<number | null>(null);
  const measure = useRef(() => {});
  const ids = filters.map((filter) => filter.id).join();
  const [fit, setFit] = useState<Readonly<{ ids: string; kept: number }> | null>(null);
  useLayoutEffect(() => {
    measure.current = () => {
      const node = ref.current;
      if (!node) return;
      const known = restWidths.current;
      for (const slot of node.querySelectorAll<HTMLElement>('[data-filter-slot]')) {
        const id = slot.dataset.filterSlot ?? '';
        if (slot.dataset.rest !== undefined || !known.has(id)) known.set(id, slot.offsetWidth);
      }
      const trigger = node.querySelector<HTMLElement>('[data-filter-menu]');
      if (trigger?.offsetWidth && trigger.dataset.filterSolo === undefined)
        menu.current ??= trigger.offsetWidth;
      const lone = node.querySelector<HTMLElement>('[data-filter-lone]')?.offsetWidth ?? 0;
      const kept = keptFilterCount({
        widths: filters.map((filter) => known.get(filter.id) ?? 0),
        available: contentWidth(node),
        gap: CHIP_GAP,
        trailing: phone ? 0 : spanOf([Math.min(lone, TEXT_MIN), CLEAR_ROOM], CHIP_GAP),
        menu: (menu.current ?? MENU_FALLBACK) + COUNT_ROOM,
        menuAlways,
      });
      setFit((last) => (last?.ids === ids && last.kept === kept ? last : { ids, kept }));
    };
    measure.current();
  });
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new ResizeObserver(() => measure.current());
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const measured = fit?.ids === ids;
  return { ref, kept: measured ? fit.kept : filters.length, measured };
}
