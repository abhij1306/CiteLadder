import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';

export const TAG_FACE = cn(
  textRoleClass('chip'),
  'border border-transparent bg-state-selected inline-flex min-h-tag max-w-full min-w-0 shrink-0 items-center gap-0.5 rounded-mark px-1.5 normal-nums whitespace-nowrap site:px-2 site:text-caption',
);

export const CHIP_FACE =
  'text-caption text-ink-2 inline-flex max-w-full min-w-0 items-center gap-1 rounded-mark border px-1 align-baseline no-underline';

export const LINK_LOOK = {
  plain: undefined,
  'row-title':
    'focus-ring-inset text-label text-ink self-start no-underline before:absolute before:inset-0',
  'list-row':
    'focus-ring rounded-mark min-w-0 flex-1 truncate before:absolute before:inset-x-0 before:inset-y-0',
  crumb:
    'hover:text-ink focus-ring rounded-mark font-emphasis block min-h-6 max-w-68 min-w-6 truncate px-1 py-0.5 hover:underline app:font-plain',
  tag: cn(TAG_FACE, 'hover:overlay-hover focus-ring align-middle no-underline'),
  'source-chip': cn(
    CHIP_FACE,
    'border-transparent bg-state-hover text-ink hover:overlay-hover no-underline',
  ),
} as const;

export type LinkLook = keyof typeof LINK_LOOK;
