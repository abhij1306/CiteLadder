import { expect, it } from 'vitest';

import { itemRevenueProjection } from '../src/referrals/item-revenue.ts';

const day = '2026-10-02';

it('leaves an item day incomplete while a purchase row’s session source is unclassified', () => {
  const sources = new Map([
    ['chatgpt.com', 'chatgpt'],
    ['ordinary.example', null],
  ]);
  const classifications = {
    classified: (row: { source: string }) => sources.has(row.source),
    aiSource: (_p: string, _d: string, source: string) => sources.get(source) ?? null,
  };
  const quality = { day, revision: 0, flags: [], not_yet_reported: false, currency_code: 'USD' };
  const item = (source: string, itemRevenue: number) => ({
    id: source,
    dataset: 'ga4_item_source_medium_daily',
    property_ref: 'p',
    day,
    dimension_key: ['SKU', source, 'referral', day].join(' | '),
    metrics: { itemRevenue, itemsPurchased: 1 },
  });
  const project = (rows: ReturnType<typeof item>[]) =>
    itemRevenueProjection({ rows, quality: [quality], classifications });
  const known = [item('chatgpt.com', 9), item('ordinary.example', 4)];
  expect([
    project(known).days[0]?.complete,
    project([...known, item('pending.example', 3)]).days[0]?.complete,
    project(known).items.map((i) => i.ai_item_revenue),
  ]).toEqual([true, false, [9]]);
});
