import type { InternalLinkPage } from '@citeladder/contracts/site-health';

import { policy } from '../config.ts';
import { record } from '../db/json.ts';
import { forEachYielding } from '../event-loop.ts';
import type { LinkContext } from './internal-link-candidates.ts';
import { twinKey } from './internal-link-locale.ts';
import { linkUrl } from './internal-link-url.ts';

const CHROME_REGIONS = new Set(['nav', 'header', 'footer', 'aside']);
const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

export class ContextualTargets {
  readonly #addresses = new Map<string, string>();
  #room = policy.internal_links.max_contextual_target_chars;
  async read(facts: Record<string, unknown>, url: string) {
    const { anchors } = record(facts.links);
    const targets = new Set<string>();
    let cut = false;
    const read = (raw: unknown) => {
      if (cut) return;
      const anchor = record(raw);
      if (anchor.is_internal !== true || CHROME_REGIONS.has(text(anchor.region))) return;
      const target = linkUrl(text(anchor.url), url);
      if (!target) return;
      const known = this.#addresses.get(target);
      if (known === undefined) {
        cut = target.length > this.#room;
        if (cut) return;
        this.#room -= target.length;
        this.#addresses.set(target, target);
      }
      targets.add(known ?? target);
    };
    await forEachYielding(Array.isArray(anchors) ? anchors : [], read);
    return { targets: cut ? [] : [...targets], cut };
  }
}

type LinkedPage = Pick<InternalLinkPage, 'analysis_id' | 'url' | 'contextual_targets'>;

export async function keepSelectedTargets(
  pages: LinkedPage[],
  context: Record<string, LinkContext>,
) {
  const keys = new Set(
    pages.flatMap((page) =>
      [page.url, ...(context[page.analysis_id]?.twins ?? [])].map((url) => twinKey(url)),
    ),
  );
  const matches = new Map<string, boolean>();
  const selected = (target: string) => {
    const match = matches.get(target) ?? keys.has(twinKey(target));
    matches.set(target, match);
    return match;
  };
  let room = policy.internal_links.max_selected_target_chars;
  const cut = new Set<string>();
  for (const page of pages) {
    const targets: string[] = [];
    await forEachYielding(page.contextual_targets, (target) => {
      // NOSONAR
      if (selected(target)) targets.push(target);
    });
    const chars = targets.reduce((total, target) => total + target.length, 0);
    const fits = chars <= room;
    if (fits) room -= chars;
    page.contextual_targets = fits ? targets : [];
    if (!fits) cut.add(page.analysis_id);
  }
  return cut;
}
