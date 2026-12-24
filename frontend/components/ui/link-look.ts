import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';

export const TAG_FACE = cn(
  textRoleClass('chip'),
  'border border-transparent bg-state-selected inline-flex min-h-tag max-w-full min-w-0 shrink-0 items-center gap-0.5 rounded-full px-2 normal-nums whitespace-nowrap site:min-h-6 site:rounded-mark site:text-caption',
);

export const CHIP_FACE = cn(
  textRoleClass('caption'),
  'inline-flex max-w-full min-w-0 items-center gap-1 rounded-mark border px-1 align-baseline no-underline',
);

export const TOUCH_HIT =
  'pointer-coarse:relative pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:left-1/2 pointer-coarse:before:-translate-1/2 pointer-coarse:before:size-[max(100%,var(--target-hit))]';

export const LINK_LOOK = {
  plain: undefined,
  'row-title': cn(
    textRoleClass('label'),
    'focus-ring-inset self-start no-underline before:absolute before:inset-0',
  ),
  'list-row':
    'focus-ring rounded-mark min-w-0 flex-1 wrap-anywhere before:absolute before:inset-x-0 before:inset-y-0',
  crumb:
    'hover:text-ink focus-ring rounded-mark font-emphasis block min-h-6 max-w-68 min-w-6 truncate -mx-1 px-1 py-0.5 hover:underline app:font-plain pointer-coarse:-my-2.5 pointer-coarse:py-3',
  tag: cn(TAG_FACE, 'hover:overlay-hover focus-ring align-middle no-underline'),
  'source-card': cn(
    'focus-ring-inset border-rule bg-panel text-ink hover:overlay-hover rounded-card flex w-full min-w-0 flex-col gap-2 border p-3 no-underline',
    'data-active:bg-state-selected data-you:border-accent data-you:bg-accent-wash',
  ),
  'source-chip': cn(
    CHIP_FACE,
    'border-transparent bg-state-hover text-ink hover:overlay-hover no-underline',
  ),
} as const;

export type LinkLook = keyof typeof LINK_LOOK;
