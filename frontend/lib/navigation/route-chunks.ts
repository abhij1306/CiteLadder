const loaders = new Map<string, () => Promise<unknown>>();

export const IDLE_PRELOAD_PATHS = ['/projects', '/visibility', '/prompts', '/site'] as const;

export function registerRouteChunk(path: string, load: () => Promise<unknown>): void {
  loaders.set(path, load);
}

export function preloadRouteChunk(pathname: string): void {
  void loaders
    .get(pathname)?.()
    .catch(() => undefined);
}

function whenIdle(run: () => void): () => void {
  const handle = window.requestIdleCallback?.(run);
  if (handle !== undefined) return () => window.cancelIdleCallback?.(handle);
  const timer = window.setTimeout(run, 0);
  return () => window.clearTimeout(timer);
}

export function preloadRouteChunksWhenIdle(paths: readonly string[]): () => void {
  let cancel = () => {};
  let stopped = false;
  const next = ([path, ...rest]: readonly string[]) => {
    if (stopped || path === undefined) return;
    cancel = whenIdle(() => {
      void Promise.resolve(loaders.get(path)?.())
        .catch(() => undefined)
        .then(() => next(rest));
    });
  };
  next(paths);
  return () => {
    stopped = true;
    cancel();
  };
}
