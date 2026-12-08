import type { NetSentiment, WebSearchShare as WebSearch } from '@citeladder/contracts/visibility';
import type { ShoppingShare } from '@citeladder/contracts/commerce-suite';

import { netSentiment, pooledSentiment, type Mention } from '../perception/metrics.ts';
import type { BrandCount } from './brand-identities.ts';
import { searchOf } from './prompt-answers.ts';
import { answerEvidence } from '../config/answer-evidence.ts';

type Answer = {
  id: string;
  search_used: boolean;
  fanout_state: string;
  logical_engine: string;
  answer_format_state: string;
  answer_formats: string[] | null;
};

function shareOfVoice(named: readonly BrandCount[]): number | null {
  const total = named.reduce((sum, entry) => sum + entry.responses, 0);
  const brand = named.reduce(
    (sum, entry) => sum + (entry.kind === 'brand' ? entry.responses : 0),
    0,
  );
  return total ? brand / total : null;
}

function pooledSearch(parts: readonly Pick<WebSearch, 'searched' | 'reported'>[]): WebSearch {
  const searched = parts.reduce((sum, part) => sum + part.searched, 0);
  const reported = parts.reduce((sum, part) => sum + part.reported, 0);
  return { searched, reported, share: reported ? searched / reported : null };
}

function pooledShopping(parts: readonly Pick<ShoppingShare, 'carousel' | 'observed'>[]) {
  const carousel = parts.reduce((sum, part) => sum + part.carousel, 0);
  const observed = parts.reduce((sum, part) => sum + part.observed, 0);
  return { carousel, observed, share: observed ? carousel / observed : null };
}

function shoppingOf(answered: readonly Answer[]): ShoppingShare {
  const read = answered.filter(
    (answer) =>
      answer.logical_engine === answerEvidence.shopping_rate_engine &&
      answer.answer_format_state === 'observed',
  );
  const carousel = read.filter((answer) => answer.answer_formats?.includes('shopping')).length;
  return pooledShopping([{ carousel, observed: read.length }]);
}

export function promptSignals(input: {
  answered: readonly Answer[];
  named: readonly BrandCount[];
  brandMentions: ReadonlyMap<string, Mention[]> | undefined;
}) {
  const reported = input.answered.filter((answer) => searchOf(answer) !== 'not_reported');
  const { brandMentions } = input;
  return {
    share_of_voice: shareOfVoice(input.named),
    sentiment: brandMentions
      ? netSentiment(input.answered.flatMap((answer) => brandMentions.get(answer.id) ?? []))
      : null,
    web_search: pooledSearch([
      {
        searched: reported.filter((answer) => answer.search_used).length,
        reported: reported.length,
      },
    ]),
    shopping: shoppingOf(input.answered),
  };
}

export function pooledSignals(
  items: readonly {
    sentiment?: NetSentiment | null;
    web_search?: WebSearch;
    shopping?: ShoppingShare;
  }[],
  named: readonly BrandCount[],
) {
  const sentiments = items.flatMap((item) => (item.sentiment ? [item.sentiment] : []));
  return {
    share_of_voice: shareOfVoice(named),
    sentiment: sentiments.length === items.length ? pooledSentiment(sentiments) : null,
    web_search: pooledSearch(items.flatMap((item) => (item.web_search ? [item.web_search] : []))),
    shopping: pooledShopping(items.flatMap((item) => (item.shopping ? [item.shopping] : []))),
  };
}
