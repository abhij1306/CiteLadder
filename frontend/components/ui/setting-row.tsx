import { useId, type ComponentProps, type HTMLAttributes, type ReactNode } from 'react';

import { IconButton } from '@/components/ui/button';
import { FieldFoot, FieldName, type ControlProps } from '@/components/ui/field';
import {
  Section,
  SectionBleed,
  SectionDescription,
  SectionHeader,
  TitleCount,
} from '@/components/ui/section';

import { Check, Pencil, Trash2, X } from '@/lib/icons';
import { cn } from '@/lib/utils';

import './setting-row.css';
import { textRoleClass } from '@/components/ui/text-role';

export function SettingsGroup({
  title,
  count,
  description,
  action,
  id,
  region = true,
  children,
}: Readonly<{
  title: ReactNode;
  count?: number;
  description?: ReactNode;
  action?: ReactNode;
  id?: string;
  region?: boolean;
  children: ReactNode;
}>) {
  const titleId = useId();
  return (
    <Section id={id} aria-labelledby={region ? titleId : undefined} data-settings-group="">
      <SectionHeader actions={action}>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2
            id={titleId}
            className={cn(textRoleClass('label'), 'flex min-w-0 items-center gap-2 break-words')}
          >
            <span>
              {title}
              <TitleCount count={count} />
            </span>
          </h2>
        </div>
        {description ? <SectionDescription>{description}</SectionDescription> : null}
      </SectionHeader>
      {children}
    </Section>
  );
}

export function SettingRows({
  label,
  foot,
  onSubmit,
  density = 'compact',
  children,
}: Readonly<{
  label?: string;
  foot?: ReactNode;
  density?: 'compact' | 'roomy';
  onSubmit?: HTMLAttributes<HTMLElement>['onSubmit'];
  children: ReactNode;
}>) {
  return (
    <SectionBleed
      rows
      as={onSubmit ? 'form' : 'div'}
      noValidate={onSubmit ? true : undefined}
      onSubmit={onSubmit}
      data-setting-rows={density}
      aria-label={label}
      role={label ? 'group' : undefined}
    >
      {children}
      {foot ? (
        <div data-setting-foot="" className="flex flex-wrap items-center justify-end gap-2">
          {foot}
        </div>
      ) : null}
    </SectionBleed>
  );
}

export function SettingFlushRow({ children }: Readonly<{ children: ReactNode }>) {
  return <div data-flush-row="">{children}</div>;
}

const CONTROL_WIDTH = {
  narrow: 'w-56',
  standard: 'w-80',
  wide: 'w-120',
  choices: 'w-160',
} as const;

export function SettingRow({
  label,
  description,
  value,
  action,
  control,
  width = 'standard',
  actionWidth,
  children,
}: Readonly<{
  label: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  width?: keyof typeof CONTROL_WIDTH;
  value?: ReactNode;
  action?: ReactNode;
  actionWidth?: keyof typeof CONTROL_WIDTH;
  children?: ReactNode;
}>) {
  const hasValue = value !== undefined && value !== null;
  const bare = !control && (description === undefined || description === null);
  return (
    <div data-setting-row="" className="grid min-h-13 min-w-0 content-center gap-3">
      <div
        className={cn(
          'phone:has-[[role=switch]]:flex-nowrap flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-2',
          bare && 'phone:flex-wrap flex-nowrap',
          bare &&
            hasValue &&
            'phone:items-center has-[[data-brand-mark]]:items-center items-baseline',
        )}
      >
        <RowName label={label} description={description} fit={bare} />
        {hasValue || action ? (
          <div
            className={cn(
              'phone:ms-0 phone:justify-start ms-auto flex max-w-full min-w-0 flex-wrap items-center gap-2 has-[[role=switch]]:shrink-0',
              actionWidth ? CONTROL_WIDTH[actionWidth] : 'justify-end',
            )}
          >
            {hasValue ? (
              <div
                className={cn(
                  textRoleClass('description'),
                  'phone:text-start min-w-0 text-end break-words',
                )}
              >
                {value}
              </div>
            ) : null}
            {action}
          </div>
        ) : null}
        {control ? (
          <div className={cn('grid max-w-full min-w-0 *:w-full', CONTROL_WIDTH[width])}>
            {control}
          </div>
        ) : null}
      </div>
      {children}
    </div>
  );
}

const INLINE_ROW = 'flex min-h-13 min-w-0 flex-wrap justify-between gap-x-6 gap-y-2';

const FIELD_LAYOUT = {
  stacked: { row: 'grid min-h-13 min-w-0 gap-2', label: 'flex-1', control: undefined },
  narrow: {
    row: cn(INLINE_ROW, 'items-center'),
    label: 'flex-1',
    control: 'w-44 max-w-full *:w-full',
  },
  wide: {
    row: cn(INLINE_ROW, 'items-center'),
    label: 'flex-1',
    control: cn(CONTROL_WIDTH.standard, 'max-w-full *:w-full'),
  },
  fill: {
    row: cn(INLINE_ROW, 'items-baseline'),
    label: 'shrink-0',
    control: 'flex-1 basis-60 *:w-full',
  },
} as const;

export function SettingField({
  label,
  hint,
  error,
  required,
  inline = false,
  children,
}: Readonly<{
  label: string;
  hint?: string;
  error?: ReactNode;
  required?: boolean;
  inline?: boolean | 'wide' | 'fill';
  children: (props: ControlProps) => ReactNode;
}>) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ');
  const control = children({
    id,
    required,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': describedBy || undefined,
  });
  const layout = FIELD_LAYOUT[inline === true ? 'narrow' : inline || 'stacked'];
  return (
    <div data-setting-row="" className={layout.row}>
      <div className={cn('grid min-w-0 basis-60 content-start gap-0.5', layout.label)}>
        <label htmlFor={id} className={textRoleClass('label')}>
          <FieldName label={label} required={required} />
        </label>
        {hint ? (
          <p id={hintId} className={textRoleClass('caption')}>
            {hint}
          </p>
        ) : null}
      </div>
      <div className={cn('grid min-w-0 gap-1', layout.control)}>
        {control}
        {error ? <FieldFoot id={errorId} error={error} /> : null}
      </div>
    </div>
  );
}

function RowName({
  label,
  description,
  fit,
}: Readonly<{ label: ReactNode; description?: ReactNode; fit: boolean }>) {
  return (
    <div
      className={cn(
        'grid min-w-0 flex-1 basis-60 gap-0.5',
        fit && 'phone:basis-60 phone:min-w-0 min-w-max basis-auto',
      )}
    >
      <div className={textRoleClass('label')}>{label}</div>
      {description === undefined || description === null ? null : (
        <div className={cn(textRoleClass('caption'), 'min-w-0 break-words')}>{description}</div>
      )}
    </div>
  );
}

const ROW_ACTIONS = { edit: Pencil, delete: Trash2, save: Check, cancel: X } as const;

export function RowAction({
  kind,
  ...props
}: Readonly<
  Omit<ComponentProps<typeof IconButton>, 'icon' | 'variant'> & { kind: keyof typeof ROW_ACTIONS }
>) {
  return (
    <IconButton
      {...props}
      icon={ROW_ACTIONS[kind]}
      variant={kind === 'delete' ? 'danger' : 'quiet'}
    />
  );
}
