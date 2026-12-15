import { cn } from '@/lib/utils';

export const TEXT_TONE_CLASS = {
  ink: 'text-ink',
  'ink-soft': 'text-ink-soft',
  'ink-2': 'text-ink-2',
  faint: 'text-faint',
  'accent-text': 'text-accent-text',
  positive: 'text-positive',
  negative: 'text-negative',
  warning: 'text-warning',
  info: 'text-info',
  placeholder: 'text-ink-placeholder',
} as const;

export type TextTone = keyof typeof TEXT_TONE_CLASS;

export type StatusTextTone = Extract<
  TextTone,
  'accent-text' | 'positive' | 'negative' | 'warning' | 'info'
>;

const role = (type: string, tone: TextTone) => ({ type, tone });

const TEXT_ROLE = {
  'page-title': role('text-page-title font-sans', 'ink'),
  title: role('text-title font-display', 'ink'),
  heading: role('text-heading font-sans', 'ink'),
  figure: role('text-figure font-figure tabular-nums', 'ink'),
  label: role('text-label font-sans', 'ink'),
  value: role('text-label font-sans tabular-nums', 'ink'),
  'caption-value': role('text-caption-strong font-sans tabular-nums', 'ink'),
  chip: role('text-caption-strong font-sans', 'ink'),
  plain: role('text-body font-sans', 'ink'),
  code: role('text-code font-mono', 'ink'),
  body: role('text-body font-sans', 'ink-soft'),
  'body-lg': role('text-body-lg font-sans', 'ink-soft'),
  description: role('text-body font-sans', 'ink-2'),
  caption: role('text-caption font-sans', 'ink-2'),
  'caption-strong': role('text-caption-strong font-sans', 'ink-2'),
  'caption-mono': role('text-caption font-mono', 'ink-2'),
  'table-head': role('text-table-head font-sans', 'ink-2'),
} as const;

export type TextRole = keyof typeof TEXT_ROLE;

const roleTone = (name: TextRole): TextTone => TEXT_ROLE[name].tone;

export const textRoleClass = (name: TextRole, tone: TextTone = roleTone(name)) =>
  `${TEXT_ROLE[name].type} ${TEXT_TONE_CLASS[tone]}`;

export const ABSENCE_CLASS = cn('font-plain', TEXT_TONE_CLASS.faint);

export const roleDeclarations = (name: TextRole) => {
  const { type, tone } = TEXT_ROLE[name];
  const size = type.split(' ')[0];
  return [
    `color: var(--${TEXT_TONE_CLASS[tone].replace('text-', 'text-color-')})`,
    `font-weight: var(--${size}--font-weight)`,
  ];
};
