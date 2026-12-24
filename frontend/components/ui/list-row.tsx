import {
  useId,
  useState,
  type ComponentPropsWithoutRef,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';

import { Checkbox } from '@/components/ui/checkbox';
import { Icon, LineMark } from '@/components/ui/icon';
import { Pressable, ROW_FACE } from '@/components/ui/pressable';
import { SectionBleed } from '@/components/ui/section';
import { ProjectLink } from '@/components/ui/project-link';
import { Spinner } from '@/components/ui/spinner';
import { ClampText } from '@/components/ui/clamp-text';

import { Check, ChevronDown, ChevronRight, type IconGlyph } from '@/lib/icons';
import { formatCount } from '@/lib/format';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

function listRowClasses() {
  return cn(ROW_FACE.base, ROW_FACE.rest);
}

const OPTION_KEY: Record<string, (at: number, count: number) => number> = {
  ArrowDown: (at, count) => (at + 1) % count,
  ArrowRight: (at, count) => (at + 1) % count,
  ArrowUp: (at, count) => (at - 1 + count) % count,
  ArrowLeft: (at, count) => (at - 1 + count) % count,
  Home: () => 0,
  End: (_, count) => count - 1,
};

export function OptionGroup({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <div role="radiogroup" aria-label={label} className="gap-tight flex min-w-0 flex-col">
      {children}
    </div>
  );
}

function moveAmongRadios(event: KeyboardEvent<HTMLButtonElement>) {
  const next = OPTION_KEY[event.key];
  const group = event.currentTarget.closest('[role="radiogroup"]');
  if (!next || !group) return;
  const radios = [...group.querySelectorAll<HTMLElement>('[role="radio"]:not(:disabled)')];
  const at = radios.indexOf(event.currentTarget);
  if (at === -1) return;
  event.preventDefault();
  radios[next(at, radios.length)]?.focus();
}

export function OptionRow({
  title,
  caption,
  selected,
  pending = false,
  busy = false,
  disabled,
  tabStop,
  onSelect,
}: Readonly<{
  title: ReactNode;
  caption?: ReactNode;
  selected: boolean;
  pending?: boolean;
  busy?: boolean;
  disabled?: boolean;
  tabStop: boolean;
  onSelect: () => void;
}>) {
  return (
    <Pressable
      type="button"
      onClick={() => {
        if (!busy) onSelect();
      }}
      disabled={disabled}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
      role="radio"
      aria-checked={selected}
      aria-disabled={busy || undefined}
      tabIndex={tabStop ? 0 : -1}
      onKeyDown={moveAmongRadios}
      look="option"
      selected={selected}
    >
      <span className="flex min-w-0 flex-1 items-start gap-3">
        <span className="min-w-0 flex-1">
          <ClampText text="body">{title}</ClampText>
          {caption ? (
            <ClampText text="caption" numeric>
              {caption}
            </ClampText>
          ) : null}
        </span>
        {pending ? (
          <LineMark>
            <Spinner />
          </LineMark>
        ) : null}
        {selected && !pending ? (
          <LineMark>
            <Icon icon={Check} tone="ink" />
          </LineMark>
        ) : null}
      </span>
    </Pressable>
  );
}

export function DisclosureList({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <SectionBleed as="ul" rows>
      {children}
    </SectionBleed>
  );
}

export function DisclosureRow({
  title,
  meta,
  children,
}: Readonly<{
  title: ReactNode;
  meta: ReactNode;
  children: ReactNode;
}>) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <li data-flush-row="">
      <div className="px-panel-inset grid min-w-0">
        <Pressable
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen(!open)}
          look="disclosure"
        >
          <span className="phone:flex-wrap phone:gap-y-1 phone:py-2 flex min-w-0 flex-1 items-center justify-between gap-3">
            <ClampText phoneWrap text="label" box="phone-row">
              {title}
            </ClampText>
            <span className={cn(textRoleClass('caption'), 'flex shrink-0 items-center gap-3')}>
              {meta}
            </span>
          </span>
          <Icon icon={ChevronDown} tone="ink-2" flip={open} />
        </Pressable>
        <div
          id={panelId}
          hidden={!open}
          className="bg-well rounded-control mb-2 grid min-w-0 gap-3 px-4 py-3"
        >
          {open ? children : null}
        </div>
      </div>
    </li>
  );
}

export function TreeList({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <ul aria-label={label} className="flex min-w-0 flex-col gap-0.5">
      {children}
    </ul>
  );
}

export function TreeItem({
  label,
  count,
  nested = false,
  actions,
}: Readonly<{
  label: string;
  count?: number;
  nested?: boolean;
  actions?: ReactNode;
}>) {
  return (
    <li
      data-tree-item=""
      className={cn(
        'text-ink flex min-h-control-md min-w-0 items-center gap-2 ps-3 pe-0.5',
        nested && 'ms-3',
        listRowClasses(),
      )}
    >
      <ClampText text="body" box="flex">
        {label}
      </ClampText>
      {typeof count === 'number' ? (
        <span className={cn(textRoleClass('caption'), 'shrink-0 tabular-nums')}>
          ({formatCount(count)})
        </span>
      ) : null}
      {actions}
    </li>
  );
}

const TREE_INDENT = ['', 'ms-4', 'ms-8', 'ms-12', 'ms-16', 'ms-20'] as const;
const treeIndent = (depth: number) => TREE_INDENT[Math.min(depth, TREE_INDENT.length - 1)];

export function TreeCheckOption({
  label,
  checked,
  disabled = false,
  depth = 0,
  badge,
  onCheckedChange,
}: Readonly<{
  label: string;
  checked: boolean;
  disabled?: boolean;
  depth?: number;
  badge?: ReactNode;
  onCheckedChange: (checked: boolean) => void;
}>) {
  return (
    <li className={cn('flex min-h-control-md min-w-0 items-center gap-2', treeIndent(depth))}>
      <Checkbox
        label={label}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onCheckedChange(next === true)}
      />
      {badge}
    </li>
  );
}

export function TreeItemForm({
  nested = false,
  onSubmit,
  children,
}: Readonly<{ nested?: boolean; onSubmit: () => void; children: ReactNode }>) {
  return (
    <li>
      <form
        className={cn('flex items-center gap-2', nested && 'ms-3')}
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        {children}
      </form>
    </li>
  );
}

export function ItemRow({
  icon,
  title,
  caption,
  status,
  actions,
  ...props
}: Readonly<
  Omit<ComponentPropsWithoutRef<'li'>, 'className' | 'children' | 'title'> & {
    icon: ReactNode;
    title: ReactNode;
    caption: ReactNode;
    status: ReactNode;
    actions: ReactNode;
  }
>) {
  return (
    <li {...props} className="@container min-w-0">
      <div className="phone:grid-cols-[20px_minmax(0,1fr)] @row-wide:grid-cols-[20px_minmax(0,1fr)_fit-content(40%)_auto] grid grid-cols-[20px_minmax(0,1fr)_fit-content(40%)] items-baseline gap-3">
        <span className="flex size-5 items-center justify-center before:content-['\200B']">
          {icon}
        </span>
        <div className="grid min-w-0 gap-0.5">
          <p className={textRoleClass('label')}>{title}</p>
          <div
            data-item-caption=""
            className={cn(
              textRoleClass('caption'),
              'flex min-w-0 flex-wrap items-baseline gap-x-1 gap-y-0.5',
            )}
          >
            {caption}
          </div>
        </div>
        <div
          className={cn(
            textRoleClass('caption'),
            "phone:col-start-2 before:text-label flex min-h-5 min-w-0 items-center gap-2 before:invisible before:-me-2 before:w-0 before:content-['0']",
          )}
        >
          {status}
        </div>
        <div className="@row-wide:col-auto col-start-2 -col-end-1 flex flex-wrap items-center gap-2">
          {actions}
        </div>
      </div>
    </li>
  );
}

export function LinkListRow({
  icon,
  href,
  label,
  linkLabel,
  description,
  end,
}: Readonly<{
  icon: IconGlyph;
  href: string;
  label: ReactNode;
  linkLabel: string;
  description: ReactNode;
  end?: ReactNode;
}>) {
  const detailId = useId();
  return (
    <li className="hover:overlay-hover min-h-row relative flex min-w-0 items-center">
      <span className="flex min-w-0 flex-1 items-start gap-3">
        <LineMark>
          <Icon icon={icon} tone="ink-2" />
        </LineMark>
        <span className={cn(textRoleClass('plain'), 'flex min-w-0 flex-1 flex-col gap-0.5')}>
          <span className="flex min-w-0 items-start justify-between gap-3">
            <ProjectLink
              href={href}
              aria-label={linkLabel}
              aria-describedby={end ? `${detailId} ${detailId}-end` : detailId}
              look="row-title"
            >
              {label}
            </ProjectLink>
            {end ? (
              <LineMark>
                <span
                  id={`${detailId}-end`}
                  className={cn(textRoleClass('caption'), 'shrink-0 whitespace-nowrap')}
                >
                  {end}
                </span>
              </LineMark>
            ) : null}
          </span>
          <span id={detailId} className="text-ink-2 phone:sr-only line-clamp-2 min-w-0">
            {description}
          </span>
        </span>
        <LineMark>
          <Icon icon={ChevronRight} tone="ink-2" />
        </LineMark>
      </span>
    </li>
  );
}
