export class ThreadShares {
  readonly #used = new Map<string, number>();
  #floor = 0;

  #usage(owner: string) {
    return Math.max(this.#used.get(owner) ?? 0, this.#floor);
  }

  next<Job extends { owner: string }>(waiting: readonly Job[]): Job | undefined {
    const [first, ...rest] = waiting;
    if (!first) return;
    return rest.reduce(
      (best, item) => (this.#usage(item.owner) < this.#usage(best.owner) ? item : best),
      first,
    );
  }

  charge(owner: string, milliseconds: number, waiting: readonly { owner: string }[]) {
    this.#used.set(owner, this.#usage(owner) + Math.max(1, milliseconds));
    const owners = new Set([owner, ...waiting.map((job) => job.owner)]);
    this.#floor = Math.min(...[...owners].map((name) => this.#usage(name)));
    for (const [name, used] of this.#used) if (used <= this.#floor) this.#used.delete(name);
  }
}
