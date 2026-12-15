import type { SiteWorkerSettings } from './runtime.ts';

type CadenceSettings = Omit<SiteWorkerSettings['scoreRefresh'], 'countersSeconds' | 'issuePages'>;

export class RefreshCadence {
  readonly #marks = new Map<string, { refreshedAt: number; observed: number; pending: number }>();
  readonly #settings: CadenceSettings;
  constructor(settings: CadenceSettings) {
    this.#settings = settings;
  }
  admits(crawlId: string, at: { now?: number; pages?: number } = {}) {
    const { now = performance.now(), pages = 0 } = at;
    const { largePages, largeIntervalSeconds } = this.#settings;
    const spacingMs = largePages > 0 && pages >= largePages ? largeIntervalSeconds * 1000 : 0;
    if (this.#untriggered() && spacingMs <= 0) return true;
    const mark = this.#marks.get(crawlId);
    if (!mark) {
      this.#marks.set(crawlId, { refreshedAt: now, observed: 1, pending: 0 });
      this.#prune();
      return true;
    }
    mark.observed++;
    mark.pending++;
    const elapsed = now - mark.refreshedAt;
    const due = elapsed >= spacingMs && this.#triggered(mark, elapsed);
    if (due) {
      mark.refreshedAt = now;
      mark.pending = 0;
    }
    this.#prune();
    return due;
  }
  #untriggered() {
    return this.#settings.pageInterval <= 0 && this.#settings.minIntervalSeconds <= 0;
  }
  #triggered(mark: { observed: number; pending: number }, elapsed: number) {
    const { pageInterval, pageFraction, minIntervalSeconds } = this.#settings;
    const growing = Math.max(
      pageInterval,
      Math.ceil((mark.observed - mark.pending) * pageFraction),
    );
    return (
      this.#untriggered() ||
      (pageInterval > 0 && mark.pending >= growing) ||
      (minIntervalSeconds > 0 && elapsed >= minIntervalSeconds * 1000)
    );
  }
  #prune() {
    const cap = this.#settings.maxTrackedCrawls;
    if (cap <= 0 || this.#marks.size <= cap) return;
    const stale = [...this.#marks].sort((a, b) => a[1].refreshedAt - b[1].refreshedAt);
    for (const [id] of stale.slice(0, this.#marks.size - cap)) this.#marks.delete(id);
  }
}

export function crawlCadences(settings: SiteWorkerSettings['scoreRefresh']) {
  return {
    score: new RefreshCadence(settings),
    issues: new RefreshCadence({
      ...settings,
      pageInterval: settings.issuePages,
      pageFraction: 0,
      minIntervalSeconds: 0,
    }),
    counters: new RefreshCadence({
      ...settings,
      pageInterval: 0,
      largePages: 0,
      minIntervalSeconds: settings.countersSeconds,
    }),
    admitted: new Map<string, number>(),
  };
}
export type CrawlCadences = ReturnType<typeof crawlCadences>;
