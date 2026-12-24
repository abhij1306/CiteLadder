import { useId, type ReactNode } from 'react';

import { Icon } from '@/components/ui/icon';
import { CircleAlert } from '@/lib/icons';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

export type ControlProps = {
  id: string;
  required?: boolean;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
};

export const fieldLabelId = (id: string) => `${id}-label`;

export function Field({
  label,
  hint,
  error,
  required,
  count,
  wide = false,
  children,
}: Readonly<{
  label: string;
  hint?: string;
  error?: ReactNode;
  required?: boolean;
  count?: { used: number; max: number };
  wide?: boolean;
  children: (props: ControlProps) => ReactNode;
}>) {
  const className = wide ? 'desktop:col-span-2' : undefined;
  const id = useId();
  const messageId = `${id}-msg`;
  const message = error ?? hint;
  const name = <FieldName label={label} required={required} />;
  const control = children({
    id,
    required,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': message ? messageId : undefined,
  });
  const foot = <FieldFoot id={messageId} hint={hint} error={error} count={count} />;

  return (
    <div data-form-field="" className={cn('flex min-w-0 flex-col gap-1 site:gap-2', className)}>
      <label
        id={fieldLabelId(id)}
        htmlFor={id}
        className={cn(textRoleClass('label'), 'app:text-subheading site:font-plain')}
      >
        {name}
      </label>
      {control}
      {foot}
    </div>
  );
}

export function FieldName({ label, required }: Readonly<{ label: string; required?: boolean }>) {
  return (
    <>
      {label}
      {required ? (
        <span aria-hidden="true" className="text-ink-2 ms-0.5">
          *
        </span>
      ) : null}
    </>
  );
}

export function FieldCount({ used, max }: Readonly<{ used: number; max: number }>) {
  return (
    <span
      className={cn(
        'text-caption ms-auto shrink-0 tabular-nums',
        used >= max ? 'text-ink' : 'text-ink-2',
      )}
    >
      {`${used}/${max}`}
    </span>
  );
}

export function FieldFoot({
  id,
  hint,
  error,
  count,
}: Readonly<{
  id: string;
  hint?: string;
  error?: ReactNode;
  count?: { used: number; max: number };
}>) {
  if (!hint && !error && !count) return null;
  let note: ReactNode = <span />;
  if (error) {
    note = (
      <p
        id={id}
        role="alert"
        className={cn(textRoleClass('caption', 'negative'), 'flex items-start gap-1')}
      >
        <Icon icon={CircleAlert} size="flush" appOnly />
        <span>{error}</span>
      </p>
    );
  } else if (hint) {
    note = (
      <p id={id} className={textRoleClass('caption')}>
        {hint}
      </p>
    );
  }
  return (
    <div className="flex items-start justify-between gap-3">
      {note}
      {count ? <FieldCount used={count.used} max={count.max} /> : null}
    </div>
  );
}
