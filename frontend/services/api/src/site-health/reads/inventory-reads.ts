import { policy } from '../../config.ts';
import { ApiError } from '../../errors.ts';

type Limits = { total: number; per_workspace: number; waiting_per_workspace?: number };
type Waiting = { workspaceId: string; start: () => void };

export class InventoryReads {
  readonly #limits: Limits;
  readonly #active = new Map<string, number>();
  readonly #waiting = new Set<Waiting>();
  #running = 0;
  constructor(limits: Limits) {
    this.#limits = limits;
  }
  async run<T>(workspaceId: string, read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.#admit(workspaceId, signal);
    try {
      return await read();
    } finally {
      this.#release(workspaceId);
    }
  }
  #activeOf(workspaceId: string) {
    return this.#active.get(workspaceId) ?? 0;
  }
  #hasRoom(workspaceId: string) {
    return (
      this.#running < this.#limits.total && this.#activeOf(workspaceId) < this.#limits.per_workspace
    );
  }
  #take(workspaceId: string) {
    this.#running += 1;
    this.#active.set(workspaceId, this.#activeOf(workspaceId) + 1);
  }
  #admit(workspaceId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.#hasRoom(workspaceId)) {
      this.#take(workspaceId);
      return Promise.resolve();
    }
    const queued = [...this.#waiting].filter((entry) => entry.workspaceId === workspaceId).length;
    if (queued >= (this.#limits.waiting_per_workspace ?? Infinity))
      throw new ApiError(429, 'Too many page lists are loading for this workspace; try again', {
        headers: { 'retry-after': '2' },
      });
    return new Promise<void>((resolve, reject) => {
      const entry: Waiting = {
        workspaceId,
        start: () => {
          signal?.removeEventListener('abort', leave);
          resolve();
        },
      };
      const leave = () => {
        this.#waiting.delete(entry);
        reject(signal?.reason);
      };
      this.#waiting.add(entry);
      signal?.addEventListener('abort', leave, { once: true });
    });
  }
  #release(workspaceId: string) {
    this.#running -= 1;
    const active = this.#activeOf(workspaceId) - 1;
    if (active > 0) this.#active.set(workspaceId, active);
    else this.#active.delete(workspaceId);
    for (const entry of this.#waiting) {
      if (!this.#hasRoom(entry.workspaceId)) continue;
      this.#waiting.delete(entry);
      this.#take(entry.workspaceId);
      entry.start();
    }
  }
}

export const inventoryReads = new InventoryReads(policy.site_health.reads.inventory_reads);
