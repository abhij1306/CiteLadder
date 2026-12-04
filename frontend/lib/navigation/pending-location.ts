import { useSyncExternalStore } from 'react';
import { useLocation, type Location } from 'react-router-dom';

type NavigationRouter = {
  subscribe: (
    listener: (state: { location: Location; navigation: { location?: Location } }) => void,
  ) => () => void;
};

const listeners = new Set<() => void>();
let pending: Location | null = null;

function setPending(next: Location): void {
  if (next === pending) return;
  pending = next;
  for (const listener of listeners) listener();
}

export function trackPendingLocation(router: NavigationRouter): () => void {
  return router.subscribe(({ location, navigation }) =>
    setPending(navigation.location ?? location),
  );
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useShownLocation(): Location {
  const committed = useLocation();
  const next = useSyncExternalStore(
    subscribe,
    () => pending,
    () => null,
  );
  return next && next.key !== committed.key ? next : committed;
}
