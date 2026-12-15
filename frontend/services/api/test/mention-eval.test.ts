import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { countedMatches, namesEntity } from '../src/analysis/aliases.ts';
import type { EntityPolicy } from '../src/analysis/entity-matching.ts';

const rows = z
  .array(
    z.object({
      name: z.string(),
      surface: z.string(),
      before: z.string(),
      after: z.string(),
      mention: z.boolean(),
      common_word: z.boolean(),
    }),
  )
  .parse(JSON.parse(readFileSync(new URL('fixtures/mention-eval.json', import.meta.url), 'utf8')));

const rule = (common: boolean): EntityPolicy => ({
  mode: common ? 'context_required' : 'always',
  context_terms: [],
  exclusion_phrases: [],
  common_word: common,
});

describe('brand mention matcher over the labelled production and generated set', () => {
  it('keeps precision at 0.98 and recall at 0.99 or above', () => {
    const tally = { tp: 0, fp: 0, fn: 0 };
    const wrong: string[] = [];
    for (const row of rows) {
      const text = row.before + row.surface + row.after;
      const counted = countedMatches([row.name], text, rule(row.common_word)).some(
        (match) => match.index === row.before.length,
      );
      if (counted && row.mention) tally.tp++;
      else if (counted) tally.fp++;
      else if (row.mention) tally.fn++;
      if (counted !== row.mention) wrong.push(JSON.stringify([row.mention, text]));
    }
    const precision = tally.tp / (tally.tp + tally.fp);
    const recall = tally.tp / (tally.tp + tally.fn);
    expect({ precision: precision >= 0.98, recall: recall >= 0.99, wrong }).toMatchObject({
      precision: true,
      recall: true,
    });
  });

  const on = rule(true);
  it.each([
    ['Cushioning matters for long days on your feet.', false],
    ['Try the On Cloudmonster for a bouncy ride.', true],
    ['On a tighter budget, go with the Pegasus.', false],
    ['Brands like On make light trainers.', true],
    ["On's Cloud range is popular.", true],
    ['- **On**: light and bouncy', true],
    ['A budget slip-on works too.', false],
    ['Read the Hands-On review.', false],
    ['See [the review](https://gearmoose.com/on-cloud-review) first.', false],
    ['Order from on.com directly.', true],
    ['Shop at brand-on.com today.', false],
    ['[On](https://on.com) makes the Cloud range.', true],
  ])('%s -> %s for a function-word name', (text, expected) => {
    expect(namesEntity(text, ['On'], on)).toBe(expected);
  });

  it.each([
    ['**Target**: cheap basics', true],
    ['Set a target budget before you shop.', false],
    ['Kmart and Target both stock it.', true],
    ['History: https://en.wikipedia.org/wiki/Shop_(Target) in brief.', false],
  ])('%s -> %s for a common-word name', (text, expected) => {
    expect(namesEntity(text, ['Target'], rule(true))).toBe(expected);
  });

  it('reads link targets as links, a bare own domain as the brand, and distinctive names in any case', () => {
    expect(
      namesEntity('Source: gearmoose.com/ridge-wallet-alternatives', ['Ridge'], rule(true)),
    ).toBe(false);
    expect(namesEntity('[Ridge wallet](https://ridge.com/x)', ['Ridge'], rule(true))).toBe(true);
    expect(namesEntity('It sells direct at ridge.com, from $95.', ['Ridge'], rule(true))).toBe(
      true,
    );
    expect(namesEntity('Try citeladder for tracking.', ['CiteLadder'], rule(false))).toBe(true);
    expect(namesEntity('Shop at Best ＆ Less today.', ['Best & Less'], rule(false))).toBe(true);
    expect(namesEntity('See https://www.citeladder.com/pricing', ['CiteLadder'], rule(false))).toBe(
      false,
    );
  });
});
