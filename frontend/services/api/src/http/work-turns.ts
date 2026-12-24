import { interactiveCapacity, workTurnCapacity } from '../config/execution.ts';
import { ApiError } from '../errors.ts';
import { requestLife } from './request-life.ts';

type Capacity = {
  slots: number;
  perHolder: number;
  waiting: number;
  waitSeconds: number;
  retryAfterSeconds: number;
  bytes?: { total: number; perHolder: number };
};
type Waiting = { holder: string; until: number; start: () => void };
export type HoldBytes = (bytes: number) => void;
type WorkOptions = { waitSeconds?: number; outlivesRequest?: boolean };

const BUSY = 'The server is busy with other large requests; try again shortly';

export class WorkTurns {
  private readonly capacity: Capacity;
  private readonly running = new Map<string, number>();
  private readonly bytes = new Map<string, number>();
  private readonly waiting: Waiting[] = [];
  private readonly stopping = new AbortController();
  private idle: (() => void) | undefined;
  constructor(capacity: Capacity) {
    this.capacity = capacity;
  }

  async run<T>(
    holder: string,
    work: (signal: AbortSignal) => Promise<T>,
    { waitSeconds = this.capacity.waitSeconds, outlivesRequest = false }: WorkOptions = {},
  ): Promise<T> {
    const life = requestLife();
    const signal =
      life && !outlivesRequest
        ? AbortSignal.any([this.stopping.signal, life.closed()])
        : this.stopping.signal;
    await this.turn(holder, signal, (life?.startedAt ?? Date.now()) + waitSeconds * 1000);
    try {
      return await work(signal);
    } catch (error) {
      throw signal.aborted ? this.refusal(503, BUSY) : error;
    } finally {
      this.release(holder);
    }
  }

  async holding<T>(holder: string, work: (hold: HoldBytes) => Promise<T>): Promise<T> {
    const { total, perHolder } = this.capacity.bytes ?? { total: Infinity, perHolder: Infinity };
    let mine = 0;
    try {
      return await work((bytes) => {
        const all = [...this.bytes.values()].reduce((sum, held) => sum + held, bytes);
        const own = (this.bytes.get(holder) ?? 0) + bytes;
        if (all > total || own > perHolder) throw this.refusal(429, BUSY);
        this.bytes.set(holder, own);
        mine += bytes;
      });
    } catch (error) {
      throw requestLife()?.closed().aborted ? this.refusal(503, BUSY) : error;
    } finally {
      const left = (this.bytes.get(holder) ?? 0) - mine;
      if (left > 0) this.bytes.set(holder, left);
      else this.bytes.delete(holder);
    }
  }

  async drain(graceMs = interactiveCapacity.shutdownGraceMs): Promise<boolean> {
    this.stopping.abort(new DOMException('The server is shutting down', 'AbortError'));
    if (!this.running.size) return true;
    const settled = Promise.withResolvers<boolean>();
    this.idle = () => settled.resolve(true);
    const timer = setTimeout(() => settled.resolve(false), graceMs);
    return settled.promise.finally(() => clearTimeout(timer));
  }

  private refusal(status: 429 | 503, message: string) {
    return new ApiError(status, message, {
      headers: { 'retry-after': String(this.capacity.retryAfterSeconds) },
    });
  }

  private turn(holder: string, signal: AbortSignal, until: number): Promise<void> {
    if (signal.aborted) throw this.refusal(503, BUSY);
    if (this.waiting.filter((next) => next.holder === holder).length >= this.capacity.waiting)
      throw this.refusal(
        429,
        'Your earlier requests of this kind are still running; try again when they finish',
      );
    const turn = Promise.withResolvers<void>();
    const next = { holder, until, start: turn.resolve };
    this.waiting.push(next);
    this.startWaiting();
    if (!this.waiting.includes(next)) return turn.promise;
    const giveUp = (status: 429 | 503) => {
      const index = this.waiting.indexOf(next);
      if (index < 0) return;
      this.waiting.splice(index, 1);
      turn.reject(this.refusal(status, BUSY));
    };
    const timer = setTimeout(giveUp, Math.max(0, until - Date.now()), 429);
    const ended = () => giveUp(503);
    signal.addEventListener('abort', ended, { once: true });
    return turn.promise.finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', ended);
    });
  }

  private startWaiting() {
    while (this.held() < this.capacity.slots) {
      const next = this.waiting
        .filter(({ holder }) => this.runningFor(holder) < this.capacity.perHolder)
        .toSorted(
          (a, b) => this.runningFor(a.holder) - this.runningFor(b.holder) || a.until - b.until,
        )
        .at(0);
      if (!next) return;
      this.waiting.splice(this.waiting.indexOf(next), 1);
      this.running.set(next.holder, this.runningFor(next.holder) + 1);
      next.start();
    }
  }

  private release(holder: string) {
    const left = this.runningFor(holder) - 1;
    if (left > 0) this.running.set(holder, left);
    else this.running.delete(holder);
    this.startWaiting();
    if (!this.running.size) this.idle?.();
  }

  private runningFor(holder: string) {
    return this.running.get(holder) ?? 0;
  }

  private held() {
    return [...this.running.values()].reduce((total, held) => total + held, 0);
  }
}

export const answerReadTurns = new WorkTurns(workTurnCapacity.answerReads);
export const heavyWorkTurns = new WorkTurns(workTurnCapacity.heavyWork);
export const crawlLogBatchTurns = new WorkTurns(workTurnCapacity.crawlLogBatches);

export const drainWorkTurns = async () => {
  const drained = [answerReadTurns, heavyWorkTurns, crawlLogBatchTurns].map((turns) =>
    turns.drain(),
  );
  return (await Promise.all(drained)).every(Boolean);
};
