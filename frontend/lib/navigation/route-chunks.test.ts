import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { preloadRouteChunksWhenIdle, registerRouteChunk } from './route-chunks';

const idle: Array<() => void> = [];

function runIdle() {
  const run = idle.shift();
  run?.();
}

afterEach(() => {
  idle.length = 0;
  vi.unstubAllGlobals();
});

describe('preloadRouteChunksWhenIdle', () => {
  it('loads each registered screen in its own idle turn and stops when cancelled', async () => {
    vi.stubGlobal('requestIdleCallback', (run: () => void) => idle.push(run));
    vi.stubGlobal('cancelIdleCallback', () => idle.splice(0));
    const loaded: string[] = [];
    for (const path of ['/a', '/b', '/c'])
      registerRouteChunk(path, async () => {
        loaded.push(path);
      });

    const stop = preloadRouteChunksWhenIdle(['/a', '/missing', '/b', '/c']);
    expect(loaded).toEqual([]);

    runIdle();
    await vi.waitFor(() => expect(idle).toHaveLength(1));
    runIdle();
    await vi.waitFor(() => expect(idle).toHaveLength(1));
    runIdle();
    await vi.waitFor(() => expect(loaded).toEqual(['/a', '/b']));
    await vi.waitFor(() => expect(idle).toHaveLength(1));
    stop();

    expect(idle).toEqual([]);
    expect(loaded).toEqual(['/a', '/b']);
  });
});
