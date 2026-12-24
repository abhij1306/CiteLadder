import { setImmediate as nextTurn } from 'node:timers/promises';

const TURN_MS = 25;

export async function forEachYielding<T>(
  items: Iterable<T>,
  visit: (item: T) => void,
  signal?: AbortSignal,
) {
  let turnEnds = performance.now() + TURN_MS;
  for (const item of items) {
    if (performance.now() >= turnEnds) {
      await nextTurn(); // NOSONAR
      signal?.throwIfAborted();
      turnEnds = performance.now() + TURN_MS;
    }
    visit(item);
  }
}
