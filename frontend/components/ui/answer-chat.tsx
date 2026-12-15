import type { ReactNode } from 'react';

import { ExternalHttpLink } from '@/components/ui/external-http-link';
import { CHIP_FACE } from '@/components/ui/link-look';
import { TitleCount } from '@/components/ui/section';
import { UserBubble } from '@/components/ui/user-bubble';

import { Icon } from '@/components/ui/icon';
import { ArrowUpRight, UserRound } from '@/lib/icons';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

export function AnswerLayout({
  main,
  rail,
  railLabel,
}: Readonly<{ main: ReactNode; rail: ReactNode; railLabel: string }>) {
  return (
    <div className="desktop:grid-cols-[minmax(0,1fr)_20rem] gap-y-panel-inset grid min-w-0">
      <div className="desktop:pe-panel-inset gap-panel-inset grid min-w-0 content-start">
        {main}
      </div>
      <aside
        aria-label={railLabel}
        className="desktop:border-s desktop:ps-panel-inset border-rule min-w-0"
      >
        <div className="desktop:sticky desktop:top-0 gap-workspace flex min-w-0 flex-col">
          {rail}
        </div>
      </aside>
    </div>
  );
}

export function ChatThread({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <ol aria-label={label} className="gap-workspace flex min-w-0 flex-col">
      {children}
    </ol>
  );
}

export function UserMessage({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <li className="flex min-w-0 items-start justify-end gap-3">
      <UserBubble>
        <span className="font-emphasis">{children}</span>
      </UserBubble>
      <span
        aria-hidden
        className="bg-primary text-on-primary grid size-8 shrink-0 place-items-center rounded-full"
      >
        <Icon icon={UserRound} />
      </span>
    </li>
  );
}

export function AssistantMessage({
  identity,
  meta,
  children,
}: Readonly<{ identity: ReactNode; meta?: ReactNode; children: ReactNode }>) {
  return (
    <li className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-col gap-1">
        <span
          className={cn(textRoleClass('label'), 'min-h-control-md flex min-w-0 items-center gap-2')}
        >
          {identity}
        </span>
        {meta ? <p className={textRoleClass('caption')}>{meta}</p> : null}
      </div>
      {children}
    </li>
  );
}

export function SourceCard({
  cardKey,
  href,
  active,
  you,
  mark,
  domain,
  title,
  url,
  tag,
  count,
}: Readonly<{
  cardKey: string;
  href: string | null;
  active: boolean;
  you: boolean;
  mark: ReactNode;
  domain: string;
  title: string;
  url: string;
  tag: ReactNode;
  count: ReactNode;
}>) {
  return (
    <li data-card-key={cardKey} className="flex w-56 max-w-full min-w-0 shrink-0 snap-start">
      <ExternalHttpLink
        href={href}
        title={url}
        data-active={active || undefined}
        data-you={you || undefined}
        look="source-card"
      >
        <span className={cn(textRoleClass('caption'), 'flex min-w-0 items-center gap-2')}>
          {mark}
          <span className="min-w-0 truncate">{domain}</span>
          {you ? <YouMark /> : null}
        </span>
        <span className={cn(textRoleClass('label'), 'line-clamp-2 min-h-10 text-pretty')}>
          {title}
        </span>
        <span className="mt-auto flex min-w-0 flex-wrap items-center gap-2">
          {tag}
          <span className={cn(textRoleClass('caption'), 'ms-auto tabular-nums')}>{count}</span>
        </span>
        {href ? <span className="sr-only">(opens in a new tab)</span> : null}
      </ExternalHttpLink>
    </li>
  );
}

export function YouMark() {
  return (
    <span className="bg-accent-wash text-accent-text rounded-mark text-eyebrow font-emphasis px-1">
      You
    </span>
  );
}

export function MentionChip({
  position,
  mark,
  you,
  children,
  ...data
}: Readonly<{
  position: number;
  mark: ReactNode;
  you: boolean;
  children: ReactNode;
  'data-brand-chip'?: string;
}>) {
  return (
    <span {...data} className={cn(CHIP_FACE, 'border-accent text-ink bg-panel border-dashed')}>
      <span className="text-accent-text font-emphasis tabular-nums">
        <span className="sr-only">Position </span>
        {position}
      </span>
      {mark}
      <span className="font-emphasis min-w-0 wrap-anywhere">{children}</span>
      {you ? <YouMark /> : null}
    </span>
  );
}

export function CitationChip({
  href,
  mark,
  you,
  onActive,
  children,
  ...data
}: Readonly<{
  href: string | null;
  mark: ReactNode;
  you: boolean;
  onActive?: (active: boolean) => void;
  children: ReactNode;
  'data-source-chip'?: string;
}>) {
  const on = () => onActive?.(true);
  const off = () => onActive?.(false);
  return (
    <ExternalHttpLink
      {...data}
      href={href}
      look="source-chip"
      onPointerEnter={on}
      onPointerLeave={off}
      onFocus={on}
      onBlur={off}
    >
      {mark}
      <span className="min-w-0 wrap-anywhere">{children}</span>
      {you ? <YouMark /> : null}
      <ArrowUpRight aria-hidden className="text-ink-2 size-3 shrink-0" />
      {href ? <span className="sr-only">(opens in a new tab)</span> : null}
    </ExternalHttpLink>
  );
}

export function RailSection({
  title,
  count,
  children,
}: Readonly<{ title: string; count?: number; children: ReactNode }>) {
  return (
    <section className="border-rule flex min-w-0 flex-col gap-3 border-t pt-4 first:border-t-0 first:pt-0">
      <h3 className="font-emphasis">
        {title}
        <TitleCount count={count || undefined} />
      </h3>
      {children}
    </section>
  );
}

export function RailList({
  label,
  dense = false,
  children,
}: Readonly<{ label: string; dense?: boolean; children: ReactNode }>) {
  return (
    <ol aria-label={label} className={cn('flex flex-col', dense ? 'gap-1' : 'gap-3')}>
      {children}
    </ol>
  );
}

export function RailLine({ children }: Readonly<{ children: ReactNode }>) {
  return <span className="flex min-w-0 items-center gap-2">{children}</span>;
}

export function RailItem({ children }: Readonly<{ children: ReactNode }>) {
  return <li className="flex min-w-0 flex-col gap-1">{children}</li>;
}

export function RailRank({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <span className={cn(textRoleClass('caption'), 'w-6 shrink-0 tabular-nums')}>{children}</span>
  );
}

export function QueryItem({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <li
      className={cn(
        textRoleClass('plain'),
        'border-rule flex min-h-10 items-center border-t py-2 first:border-t-0',
      )}
    >
      {children}
    </li>
  );
}
