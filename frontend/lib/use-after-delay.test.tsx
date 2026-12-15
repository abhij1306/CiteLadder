import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { useAfterDelay } from './use-after-delay';

describe('useAfterDelay', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('turns true once the delay has passed while active', () => {
    const { result } = renderHook(() => useAfterDelay(500, true));
    act(() => vi.advanceTimersByTime(499));
    expect(result.current).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe(true);
  });

  it('never fires while inactive and waits the full delay again after reactivation', () => {
    const { result, rerender } = renderHook(({ active }) => useAfterDelay(500, active), {
      initialProps: { active: false },
    });
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current).toBe(false);

    rerender({ active: true });
    act(() => vi.advanceTimersByTime(500));
    expect(result.current).toBe(true);

    rerender({ active: false });
    expect(result.current).toBe(false);
    rerender({ active: true });
    expect(result.current).toBe(false);
    act(() => vi.advanceTimersByTime(500));
    expect(result.current).toBe(true);
  });

  it('restarts the wait at once when the restart key changes', () => {
    const { result, rerender } = renderHook(({ run }) => useAfterDelay(500, true, run), {
      initialProps: { run: 0 },
    });
    act(() => vi.advanceTimersByTime(500));
    expect(result.current).toBe(true);

    rerender({ run: 1 });
    expect(result.current).toBe(false);
    act(() => vi.advanceTimersByTime(499));
    expect(result.current).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe(true);
  });
});
