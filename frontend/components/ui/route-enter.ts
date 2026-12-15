import { useLayoutEffect, type RefObject } from 'react';

const SWAP_MS = 50;
let skeletonLeftAt = Number.NEGATIVE_INFINITY;

export function useSkeletonExit() {
  useLayoutEffect(
    () => () => {
      skeletonLeftAt = performance.now();
    },
    [],
  );
}

export function useRouteEnter(body: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const node = body.current;
    if (!node || node.querySelector('[data-skeleton]')) return;
    if (performance.now() - skeletonLeftAt > SWAP_MS) node.setAttribute('data-enter', '');
  }, [body]);
}
