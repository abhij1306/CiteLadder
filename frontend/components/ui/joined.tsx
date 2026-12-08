import { Fragment, type ReactNode } from 'react';

import { TEXT_TONE_CLASS } from '@/components/ui/text-role';

export const shownPart = (part: ReactNode) =>
  part !== null && part !== undefined && typeof part !== 'boolean' && part !== '';

export function JoinMark() {
  return (
    <>
      {' '}
      <span className={TEXT_TONE_CLASS.faint}>·</span>{' '}
    </>
  );
}

export function Joined({ parts }: Readonly<{ parts: readonly ReactNode[] }>) {
  return parts.filter(shownPart).map((part, index) => (
    <Fragment key={index}>
      {index > 0 ? <JoinMark /> : null}
      {part}
    </Fragment>
  ));
}
