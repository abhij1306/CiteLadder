import type { ReactNode } from 'react';

import { ClampText } from '@/components/ui/clamp-text';
import { textRoleClass } from '@/components/ui/text-role';

import { cn } from '@/lib/utils';
import './facts.css';

export type Fact = Readonly<{
  label: ReactNode;
  value: ReactNode;
  key?: string;
  note?: ReactNode;
  end?: ReactNode;
}>;

type FactLayout = 'ruled' | 'inline' | 'spread' | 'columns' | 'record' | 'prose';

const LIST = {
  ruled: 'divide-rule grid divide-y [:root:not([data-public-surface])_&]:not-data-ruled:divide-y-0',
  inline: 'flex flex-wrap items-center gap-x-6 gap-y-3',
  spread: 'grid gap-2',
  columns: 'grid gap-3 desktop:grid-flow-col desktop:auto-cols-fr',
  record: 'divide-rule grid min-w-0 divide-y',
  prose: 'grid grid-cols-[max-content_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2',
} as const;

const ROW = {
  ruled: 'grid min-h-row grid-cols-label-value items-center gap-x-4 py-2',
  inline: 'flex min-w-0 max-w-full items-center gap-2',
  spread: 'flex flex-wrap items-center justify-between gap-x-4 gap-y-1',
  columns: 'grid min-w-0 gap-1',
  record:
    'grid min-h-10 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-center gap-x-3 py-2 has-[[data-fact-note]]:min-h-14',
  prose: 'contents',
} as const;

const TERM = {
  ruled: undefined,
  inline: 'shrink-0',
  spread: undefined,
  columns: undefined,
  record: 'min-w-0',
  prose: undefined,
} as const;

const VALUE = textRoleClass('value');

const DETAIL = {
  ruled: cn(VALUE, 'min-w-0 site:text-body'),
  inline: cn(VALUE, 'min-w-0'),
  spread: VALUE,
  columns: cn(
    textRoleClass('caption'),
    'flex min-h-tag min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap tabular-nums',
  ),
  record: 'flex min-w-0 items-center justify-between gap-3',
  prose: cn(textRoleClass('body'), 'min-w-0 max-w-prose text-pretty'),
} as const;

const RULED_FROM = 4;

function factKey(fact: Fact, index: number) {
  if (fact.key) return fact.key;
  return typeof fact.label === 'string' ? fact.label : String(index);
}

export function FactList({
  facts,
  layout,
  total,
  label,
}: Readonly<{
  facts: readonly Fact[];
  layout: FactLayout;
  total?: Fact;
  label?: string;
}>) {
  return (
    <dl
      aria-label={label}
      data-fact-list={layout}
      data-ruled={facts.length > RULED_FROM || undefined}
      className={cn('min-w-0', LIST[layout])}
    >
      {facts.map((fact, index) => (
        <div key={factKey(fact, index)} className={ROW[layout]}>
          <dt className={cn(textRoleClass('description'), TERM[layout])}>{fact.label}</dt>
          <dd className={DETAIL[layout]}>
            <FactValue fact={fact} layout={layout} />
          </dd>
        </div>
      ))}
      {total && layout === 'spread' ? (
        <div className={cn(ROW.spread, 'border-rule border-t pt-2')}>
          <dt className={textRoleClass('label')}>{total.label}</dt>
          <dd className={VALUE}>{total.value}</dd>
        </div>
      ) : null}
    </dl>
  );
}

function FactValue({ fact, layout }: Readonly<{ fact: Fact; layout: FactLayout }>) {
  if (layout === 'record') return <RecordValue fact={fact} />;
  if (layout === 'spread' || layout === 'prose') return fact.value;
  return <ClampText wrapOnPublic={layout === 'ruled'}>{fact.value}</ClampText>;
}

function RecordValue({ fact }: Readonly<{ fact: Fact }>) {
  return (
    <>
      <span className="min-w-0">
        <span className={cn(VALUE, 'block')}>{fact.value}</span>
        {fact.note ? (
          <span data-fact-note="" className={cn(textRoleClass('caption'), 'block')}>
            {fact.note}
          </span>
        ) : null}
      </span>
      {fact.end ? <span className={cn(VALUE, 'shrink-0 text-right')}>{fact.end}</span> : null}
    </>
  );
}
