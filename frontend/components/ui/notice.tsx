import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import {
  MessageNoticeView,
  ReadFailureNotice,
  withReference,
  type MessageNotice,
  type ReadFailure,
} from '@/components/ui/notice-message';
import { textRoleClass } from '@/components/ui/text-role';

import {
  mutationNoticeForError,
  type MutationNotice as MutationNoticeData,
} from '@/lib/api/mutation-notice';
import { cn } from '@/lib/utils';

export {
  NOTICE_TONE,
  readErrorProps,
  type NoticeTone,
  type RetryableRead,
} from '@/components/ui/notice-message';

type MutationFailure = Readonly<
  {
    kind: 'mutation';
    onRetry?: () => void;
    recovery?: ReactNode;
    className?: string;
  } & ({ notice: MutationNoticeData } | { error: unknown; act: string })
>;

type NoticeProps = MessageNotice | MutationFailure | ReadFailure;

export function Notice(props: NoticeProps) {
  switch (props.kind) {
    case 'mutation':
      return <MutationFailureNotice {...props} />;
    case 'read':
      return <ReadFailureNotice {...props} />;
    case undefined:
    case 'message':
      return <MessageNoticeView {...props} />;
    default: {
      const unreachable: never = props;
      return unreachable;
    }
  }
}

function failureNotice(
  props: Readonly<{ notice: MutationNoticeData } | { error: unknown; act: string }>,
): MutationNoticeData | null {
  if ('notice' in props) return props.notice;
  return props.error == null ? null : mutationNoticeForError(props.error, { action: props.act });
}

function MutationFailureNotice({ onRetry, recovery, className, ...source }: MutationFailure) {
  const notice = failureNotice(source);
  if (!notice) return null;
  let action: ReactNode = recovery ?? null;
  if (action === null && notice.retryable && onRetry)
    action = (
      <Button type="button" variant="secondary" onClick={onRetry}>
        Try again
      </Button>
    );
  return (
    <MessageNoticeView
      tone="negative"
      className={className}
      action={withReference(action, notice.requestId)}
    >
      <span className="block">{notice.message}</span>
      {notice.code ? (
        <span className={cn(textRoleClass('caption'), 'block')}>Support: code {notice.code}</span>
      ) : null}
    </MessageNoticeView>
  );
}

export function NoticeHeading({ children }: Readonly<{ children: ReactNode }>) {
  return <h1 className={textRoleClass('heading')}>{children}</h1>;
}

export function NoticeFrame({ children }: Readonly<{ children: ReactNode }>) {
  return <div className="p-section grid min-h-[60dvh] place-items-center">{children}</div>;
}
