import { useEffect, useEffectEvent, useRef } from 'react';

type SettleOptions = Readonly<{ skipInitial?: boolean; scope?: string }>;

export function useOnSettle(
  token: string | null,
  run: () => void,
  { skipInitial = false, scope = '' }: SettleOptions = {},
) {
  const seen = useRef<{ scope: string; token: string } | null>(null);
  const settle = useEffectEvent(run);
  useEffect(() => {
    if (token === null) return;
    const previous = seen.current;
    seen.current = { scope, token };
    if (previous?.scope === scope ? previous.token === token : skipInitial) return;
    settle();
  }, [scope, token, skipInitial]);
}
