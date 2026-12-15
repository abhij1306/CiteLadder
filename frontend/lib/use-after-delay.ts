import { useEffect, useState } from 'react';

const WAITING = Symbol('waiting');

export function useAfterDelay(ms: number, active: boolean, restartKey?: string | number): boolean {
  const [elapsedKey, setElapsedKey] = useState<string | number | undefined | typeof WAITING>(
    WAITING,
  );
  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => setElapsedKey(restartKey), ms);
    return () => {
      window.clearTimeout(timer);
      setElapsedKey(WAITING);
    };
  }, [ms, active, restartKey]);
  return active && elapsedKey === restartKey;
}
