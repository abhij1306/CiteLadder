import { emailInitials } from '@/lib/utils';

export function Avatar({ name }: Readonly<{ name: string }>) {
  return (
    <span
      aria-hidden
      className="bg-well text-ink text-caption font-emphasis grid size-7 shrink-0 place-items-center overflow-hidden rounded-full border border-transparent uppercase"
    >
      {emailInitials(name)}
    </span>
  );
}
