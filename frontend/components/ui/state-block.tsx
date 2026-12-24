import { isUnread, refreshErrorOf, type RefreshError } from '@/components/ui/retained-read';
import {
  Children,
  Fragment,
  isValidElement,
  useContext,
  useId,
  useLayoutEffect,
  type ReactNode,
} from 'react';

import { Button, ButtonEmphasis, ButtonLead, PROMOTE } from '@/components/ui/button';
import { usePageEmptyOfferRegister } from '@/components/ui/masthead-actions';
import {
  ReadFailureNotice,
  readErrorProps,
  type RetryableRead,
} from '@/components/ui/notice-message';
import { Section, SectionBleed, useOnPage } from '@/components/ui/section';
import { ShapeSkeleton, type LoadingShape } from '@/components/ui/skeleton-block';
import { StateHeadingLevelContext, type HeadingLevel } from '@/components/ui/state-heading-level';

import { CircleDashed, Inbox, type IconGlyph } from '@/lib/icons-shell';
import { cn } from '@/lib/utils';
import { Icon } from '@/components/ui/icon';

import './state-block.css';
import { textRoleClass } from '@/components/ui/text-role';

const HEADING_TAG = { 1: 'h1', 2: 'h2', 3: 'h3' } as const satisfies Record<HeadingLevel, string>;

type ActionNote = Readonly<{ id: string; text: string }>;

type BlockEmpty = Readonly<{
  kind: 'empty';
  inline?: false;
  icon?: IconGlyph;
  heading: string;
  description?: ReactNode;
  action?: ReactNode;
  actionNote?: ActionNote;
  headingLevel?: HeadingLevel;
}>;

type InlineEmpty = Readonly<{
  kind: 'empty';
  inline: true;
  message: ReactNode;
  icon?: IconGlyph;
  action?: ReactNode;
}>;

type FilteredEmpty = Readonly<{
  kind: 'filtered';
  heading?: string;
  onClear: () => void;
  headingLevel?: HeadingLevel;
}>;

type NotMeasuredCopy = Readonly<{
  description: string;
  action?: ReactNode;
}>;

type NotMeasured = NotMeasuredCopy &
  Readonly<{
    kind: 'not_measured';
    headingLevel?: HeadingLevel;
  }>;

export type StateBlockProps =
  | Readonly<{
      kind: 'loading';
      label?: string;
      shape?: LoadingShape;
    }>
  | Readonly<{
      kind: 'error';
      error: unknown;
      fallback: string;
      onRetry: () => void;
      pending?: boolean;
      title: string;
    }>
  | NotMeasured
  | BlockEmpty
  | FilteredEmpty
  | InlineEmpty;

type ScreenRead<T> = RetryableRead &
  (
    | Readonly<{ status: 'pending' }>
    | Readonly<{ status: 'error'; data?: T | undefined }>
    | Readonly<{ status: 'success'; data: T }>
  );

type ScreenState<M> =
  | Readonly<{ kind: 'ready'; data: M }>
  | Readonly<{ kind: 'state'; state: StateBlockProps }>;

export const READ_FAILED = 'The request failed or timed out.';

type Subject = Readonly<{
  subject: string;
  shape: LoadingShape;
}>;

type MeasuredOptions<T, M extends T> = Subject &
  Readonly<{
    hasMeasurement: (data: T) => data is M;
    notMeasured: NotMeasuredCopy;
  }>;

export function screenState<T>(read: ScreenRead<T>, options: Subject): ScreenState<T>;
export function screenState<T, M extends T>(
  read: ScreenRead<T>,
  options: MeasuredOptions<T, M>,
): ScreenState<M>;
export function screenState<T, M extends T>(
  read: ScreenRead<T>,
  options: Subject | MeasuredOptions<T, M>,
): ScreenState<T> {
  if (read.status === 'pending') {
    return {
      kind: 'state',
      state: { kind: 'loading', label: `Loading ${options.subject}…`, shape: options.shape },
    };
  }
  const { data } = read;
  if (data === undefined || isUnread({ ...read, data, isError: read.status === 'error' })) {
    return {
      kind: 'state',
      state: {
        kind: 'error',
        title: `Couldn't load ${options.subject}`,
        fallback: READ_FAILED,
        ...readErrorProps(read),
      },
    };
  }
  if (!('hasMeasurement' in options) || options.hasMeasurement(data)) {
    return { kind: 'ready', data };
  }
  return { kind: 'state', state: { kind: 'not_measured', ...options.notMeasured } };
}

export type TableRead<T> = RetryableRead &
  Readonly<{
    isError: boolean;
    data: T | undefined;
  }>;

type TableState = Exclude<StateBlockProps, { inline: true }>;

export type QueryTableState<S extends StateBlockProps = TableState> = Readonly<{
  state?: S | TableState;
  refreshError?: RefreshError;
}>;

export function queryTableState<T, S extends StateBlockProps = TableState>(
  read: TableRead<T>,
  {
    subject,
    loading = `Loading ${subject}…`,
    empty,
  }: Readonly<{
    subject: string;
    loading?: string;
    empty?: (data: T) => S | undefined;
  }>,
): QueryTableState<S> {
  const failure = read.isError
    ? { title: `Couldn't load ${subject}`, fallback: READ_FAILED, ...readErrorProps(read) }
    : undefined;
  if (read.data === undefined || isUnread(read)) {
    if (failure) return { state: { kind: 'error', ...failure } };
    return { state: { kind: 'loading', label: loading } };
  }
  return {
    state: empty?.(read.data),
    refreshError: read.isError ? refreshErrorOf(read, subject) : undefined,
  };
}

export function StateBlock(props: StateBlockProps) {
  const onPage = useOnPage();
  const level = useContext(StateHeadingLevelContext);
  const block =
    props.kind === 'empty' && props.inline ? (
      <InlineEmptyView {...props} />
    ) : (
      <FramedState {...props} onPage={onPage} />
    );
  if (!onPage || props.kind === 'error') return block;
  if (!framedKind(props)) return <SectionBleed>{block}</SectionBleed>;
  return (
    <Section>
      <StateHeadingLevelContext value={level}>{block}</StateHeadingLevelContext>
    </Section>
  );
}

const framedKind = (props: StateBlockProps) =>
  props.kind !== 'error' && !(props.kind === 'loading' && isFigures(props.shape));

function FramedState({
  onPage,
  ...props
}: Exclude<StateBlockProps, InlineEmpty> & Readonly<{ onPage: boolean }>) {
  const offers =
    onPage && (props.kind === 'empty' || props.kind === 'not_measured') && !!props.action;
  const register = usePageEmptyOfferRegister();
  useLayoutEffect(() => {
    if (!offers) return;
    return register?.();
  }, [offers, register]);
  const framed = framedKind(props);
  return (
    <div
      data-state-block={props.kind}
      data-state-frame={framed ? '' : undefined}
      className="min-w-0"
    >
      <BlockBody {...props} offers={offers} />
    </div>
  );
}

const isFigures = (shape: LoadingShape | undefined) => shape?.kind === 'figures';

function InlineEmptyView({ message, icon: Glyph, action }: InlineEmpty) {
  return (
    <div
      data-state-block="empty"
      data-state-block-inline=""
      className={cn(textRoleClass('description'), 'flex min-w-0 items-center gap-2')}
    >
      {Glyph ? <Icon icon={Glyph} size="flush" /> : null}
      <p className="min-w-0 flex-1">{message}</p>
      {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
}

function FilteredBody({
  heading,
  onClear,
  headingLevel,
  containerLevel,
}: FilteredEmpty & Readonly<{ containerLevel: HeadingLevel }>) {
  return (
    <EmptyBody
      heading={heading ?? 'Nothing matches these filters'}
      action={<Button onClick={onClear}>Clear filters</Button>}
      headingLevel={headingLevel ?? containerLevel}
    />
  );
}

function BlockBody({
  offers,
  ...props
}: Exclude<StateBlockProps, InlineEmpty> & Readonly<{ offers: boolean }>) {
  const containerLevel = useContext(StateHeadingLevelContext);
  switch (props.kind) {
    case 'loading':
      return (
        <ShapeSkeleton label={props.label ?? 'Loading…'} shape={props.shape ?? { kind: 'list' }} />
      );
    case 'error':
      return (
        <ReadFailureNotice
          kind="read"
          error={props.error}
          fallback={props.fallback}
          onRetry={props.onRetry}
          pending={props.pending}
          title={props.title}
        />
      );
    case 'not_measured':
      return (
        <EmptyBody
          icon={CircleDashed}
          heading="No measurements yet"
          description={props.description}
          action={props.action}
          offers={offers}
          headingLevel={props.headingLevel ?? containerLevel}
        />
      );
    case 'empty':
      return (
        <EmptyBody
          icon={props.icon}
          heading={props.heading}
          description={props.description}
          action={props.action}
          offers={offers}
          actionNote={props.actionNote}
          headingLevel={props.headingLevel ?? containerLevel}
        />
      );
    case 'filtered':
      return <FilteredBody {...props} containerLevel={containerLevel} />;
    default: {
      const exhaustive: never = props;
      return exhaustive;
    }
  }
}

function EmptyBody({
  icon: Glyph = Inbox,
  heading,
  description,
  action,
  offers,
  actionNote,
  headingLevel,
}: Readonly<{
  icon?: IconGlyph;
  heading: string;
  description?: ReactNode;
  action?: ReactNode;
  offers?: boolean;
  actionNote?: ActionNote;
  headingLevel: HeadingLevel;
}>) {
  const Heading = HEADING_TAG[headingLevel];
  const group = isValidElement<{ children?: ReactNode }>(action) && action.type === Fragment;
  const [lead, ...rest] = Children.toArray(group ? action.props.children : action);
  return (
    <div className="flex flex-col items-center text-center">
      <StatusArt glyph={Glyph} />
      <Heading className="text-subheading text-ink mt-[var(--state-title-gap,var(--spacing-loose))] text-balance">
        {heading}
      </Heading>
      {description ? (
        <p className={cn(textRoleClass('plain'), 'mt-3 max-w-state text-balance')}>{description}</p>
      ) : null}
      {action ? (
        <div className="mt-[var(--state-action-gap,var(--spacing-loose))] flex flex-wrap items-center justify-center gap-2">
          <ButtonLead value>
            <ButtonEmphasis value={offers ? PROMOTE : null}>{lead}</ButtonEmphasis>
          </ButtonLead>
          {rest}
        </div>
      ) : null}
      {actionNote ? (
        <p id={actionNote.id} className={cn(textRoleClass('caption'), 'mt-2')}>
          {actionNote.text}
        </p>
      ) : null}
    </div>
  );
}

function StatusArt({ glyph: Glyph }: Readonly<{ glyph: IconGlyph }>) {
  const id = useId().replaceAll(/[^\w-]/gu, '');
  return (
    <span aria-hidden data-status-art="">
      <svg data-status-pattern="" width="122" height="129" fill="none">
        <path stroke={`url(#${id}-rise)`} d="M1 90.868 61 1l60 89.868" opacity=".5" />
        <path stroke={`url(#${id}-fall)`} d="M121 38.132 61 128 1 38.132" opacity=".5" />
        <defs>
          <radialGradient
            id={`${id}-rise`}
            cx="0"
            cy="0"
            r="1"
            gradientTransform="matrix(0 292.218 -240.194 0 61 -19.095)"
            gradientUnits="userSpaceOnUse"
          >
            <stop stopColor="currentColor" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </radialGradient>
          <radialGradient
            id={`${id}-fall`}
            cx="0"
            cy="0"
            r="1"
            gradientTransform="matrix(0 -292.218 240.194 0 61 148.095)"
            gradientUnits="userSpaceOnUse"
          >
            <stop stopColor="currentColor" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </radialGradient>
        </defs>
      </svg>
      <Glyph className="relative size-10" stroke={1.25} />
    </span>
  );
}
