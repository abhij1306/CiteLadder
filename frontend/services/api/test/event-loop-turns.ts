import { vi } from 'vitest';

export async function turnsDuring(work: () => unknown) {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 1000));
  let turns = 0;
  let next: NodeJS.Immediate;
  const other = () => {
    turns += 1;
    next = setImmediate(other);
  };
  next = setImmediate(other);
  try {
    await work();
    return turns;
  } finally {
    clearImmediate(next);
    clock.mockRestore();
  }
}
