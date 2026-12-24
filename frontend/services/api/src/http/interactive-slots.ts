import {
  interactiveCapacity,
  interactiveDiscoveryCapacity,
  interactiveSyncCapacity,
  storeReadCapacity,
} from '../config/execution.ts';
import { ApiError } from '../errors.ts';

type Capacity = typeof interactiveCapacity;
type SlotHolder = { workspaceId: string; userId: string };
export type InteractiveSlot = {
  readonly signal: AbortSignal;
  readonly release: () => void;
};

class InteractiveSlots {
  private readonly capacity: Capacity;
  private readonly stopping = new AbortController();
  private readonly held = new Map<InteractiveSlot, SlotHolder>();
  private readonly idle = new Set<() => void>();
  constructor(capacity: Capacity = interactiveCapacity) {
    this.capacity = capacity;
  }
  refusal(holder: SlotHolder): ApiError {
    const { slotsPerHolder: most } = this.capacity;
    const tasks = most === 1 ? '1 task' : `${most} tasks`;
    return new ApiError(
      429,
      this.holdsItsShare(holder)
        ? `Your account or workspace already has ${tasks} running; try again when one finishes`
        : 'This server is busy; try again shortly',
      { headers: { 'retry-after': String(this.capacity.retryAfterSeconds) } },
    );
  }
  acquire(holder: SlotHolder): InteractiveSlot {
    const slot = this.tryAcquire(holder);
    if (slot === null) throw this.refusal(holder);
    return slot;
  }
  private heldBy({ workspaceId, userId }: SlotHolder): number {
    const held = [...this.held.values()];
    return Math.max(
      held.filter((slot) => slot.workspaceId === workspaceId).length,
      held.filter((slot) => slot.userId === userId).length,
    );
  }
  private holdsItsShare(holder: SlotHolder): boolean {
    return this.heldBy(holder) >= this.capacity.slotsPerHolder;
  }
  tryAcquire(holder: SlotHolder): InteractiveSlot | null {
    const free = this.capacity.slots - this.held.size;
    if (this.stopping.signal.aborted || free <= this.heldBy(holder)) return null;
    if (this.holdsItsShare(holder)) return null;
    let freed = false;
    const slot: InteractiveSlot = {
      signal: this.stopping.signal,
      release: () => {
        if (freed) return;
        freed = true;
        this.held.delete(slot);
        if (!this.held.size) for (const resolve of this.idle) resolve();
      },
    };
    this.held.set(slot, holder);
    return slot;
  }
  async run<T>(holder: SlotHolder, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const slot = this.acquire(holder);
    try {
      return await work(slot.signal);
    } finally {
      slot.release();
    }
  }
  async drain(graceMs = this.capacity.shutdownGraceMs): Promise<boolean> {
    this.stopping.abort(new DOMException('The server is shutting down', 'AbortError'));
    if (!this.held.size) return true;
    let timer: NodeJS.Timeout | undefined;
    let done!: () => void;
    const settled = new Promise<boolean>((resolve) => {
      done = () => resolve(true);
      this.idle.add(done);
      timer = setTimeout(() => resolve(false), graceMs);
    });
    try {
      return await settled;
    } finally {
      clearTimeout(timer);
      this.idle.delete(done);
    }
  }
}

export const interactiveSlots = new InteractiveSlots();
export const interactiveSyncSlots = new InteractiveSlots(interactiveSyncCapacity);
export const storeReadSlots = new InteractiveSlots(storeReadCapacity);
export const interactiveDiscoverySlots = new InteractiveSlots(interactiveDiscoveryCapacity);

export const drainInteractiveSlots = async () => {
  const pools = [interactiveSlots, interactiveSyncSlots, storeReadSlots, interactiveDiscoverySlots];
  return (await Promise.all(pools.map((pool) => pool.drain()))).every(Boolean);
};
