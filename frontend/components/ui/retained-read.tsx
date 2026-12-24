import type { QueryObserverLoadingErrorResult, UseQueryResult } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';

import { Notice, readErrorProps, type RetryableRead } from '@/components/ui/notice';
import { isRefusal } from '@/lib/api/errors';

type FailedRead = Readonly<{ isError: boolean; data: unknown; error: unknown }>;
export type RetainedRead = RetryableRead & FailedRead;

export type RefreshError = Readonly<{
  error: unknown;
  fallback: string;
  onRetry: () => void;
  pending?: boolean;
  title: string;
}>;

type RefreshErrors = Readonly<{
  shown: readonly string[];
  join: (id: string) => () => void;
  retries: RefObject<Map<string, () => void>>;
}>;

const RefreshErrorsContext = createContext<RefreshErrors | null>(null);

export function isUnread<T, E>(
  read: UseQueryResult<T, E>,
): read is QueryObserverLoadingErrorResult<T, E>;
export function isUnread(read: FailedRead): boolean;
export function isUnread(read: FailedRead): boolean {
  return read.isError && (read.data === undefined || isRefusal(read.error));
}

export function refreshErrorOf(read: RetryableRead, subject: string): RefreshError {
  return {
    ...readErrorProps(read),
    title: `Couldn't refresh ${subject}`,
    fallback: 'What is shown is from the last successful read.',
  };
}

export function OneRefreshNotice({ children }: Readonly<{ children: ReactNode }>) {
  const [shown, setShown] = useState<readonly string[]>([]);
  const retries = useRef(new Map<string, () => void>());
  const join = useCallback((id: string) => {
    setShown((ids) => [...ids, id]);
    return () => setShown((ids) => ids.filter((other) => other !== id));
  }, []);
  const value = useMemo<RefreshErrors>(() => ({ shown, retries, join }), [shown, join]);
  return <RefreshErrorsContext value={value}>{children}</RefreshErrorsContext>;
}

export function RefreshNotice({ title, onRetry, ...failure }: RefreshError) {
  const id = useId();
  const page = useContext(RefreshErrorsContext);
  const join = page?.join;
  const retries = page?.retries;
  useLayoutEffect(() => join?.(id), [id, join]);
  useEffect(() => {
    const held = retries?.current;
    held?.set(id, onRetry);
    return () => void held?.delete(id);
  }, [id, onRetry, retries]);
  if (page && page.shown[0] !== id) return null;
  const several = page !== null && page.shown.length > 1;
  return (
    <Notice
      kind="read"
      {...failure}
      title={several ? "Couldn't refresh everything here" : title}
      onRetry={() => {
        if (retries) for (const retry of retries.current.values()) retry();
        else onRetry();
      }}
    />
  );
}

export function StaleNotice({ read, subject }: Readonly<{ read: RetainedRead; subject: string }>) {
  if (!read.isError || isUnread(read)) return null;
  return <RefreshNotice {...refreshErrorOf(read, subject)} />;
}
