import { afterAll, expect, it } from 'vitest';

import { frozen, route, visibilityReads, type Row } from './visibility-read-support.ts';
import type { Json } from './visibility-fixtures.ts';

const { db, fixtures, get } = visibilityReads();

afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const measured = (completed: number, brand: number, owned: number) => ({
  total_completed: completed,
  brand_mention_count: brand,
  owned_citation_response_count: owned,
  brand_mention_rate: brand / completed,
  owned_citation_rate: owned / completed,
  competitor_mention_rate: { Globex: 0 },
  competitor_citation_rate: { Globex: 0 },
  share_of_voice: { mention_counts: { 'Acme Corp': brand, Globex: 0 } },
  coverage: { requested: completed, failed: 0, not_run: 0 },
  per_prompt: [{ composite_score: 60 }],
});

it('reads stored Google redirect links as unresolved, never as google.com or a measured zero', async () => {
  const tenant = await fixtures.tenant();
  const at = '2026-03-01T00:00:00Z';
  const engine = (brand: number, share: Record<string, number>, owned: number) => ({
    ...measured(2, brand, owned),
    citation_totals: { citations: 4, owned_citations: owned, owned_share: owned / 4 },
    citation_share_by_domain: share,
  });
  const overview = engine(2, { 'google.com': 1 }, 0);
  const chat = engine(1, { 'acme.example': 0.25, 'news.example': 0.75 }, 1);
  const auditId = await fixtures.audit(tenant, {
    completedAt: new Date(at),
    configuration: frozen(),
  });
  await fixtures.metricSnapshot(tenant, auditId, {
    metrics: {
      ...measured(4, 3, 1),
      citation_totals: { citations: 8, owned_citations: 1, owned_share: 0.125 },
      citation_share_by_domain: { 'google.com': 0.5 },
      per_engine: { google_ai_overview: overview, chatgpt: chat },
    } as Json,
  });
  const goto = (token: string) => ({
    url: `https://google.com/goto?url=CAES${token}`,
    domain: 'google.com',
    sourceClass: 'search_surface',
    urlHash: token.repeat(64),
  });
  const hiddenId = await fixtures.execution(tenant, {
    auditId,
    engine: 'google_ai_overview',
    analysis: { brandMentioned: true, citations: [goto('a'), goto('b'), goto('c')] },
  });
  await fixtures.execution(tenant, {
    auditId,
    promptIndex: 1,
    promptText: 'Second prompt',
    analysis: {
      brandMentioned: true,
      citations: [
        { url: 'https://news.example/a' },
        { url: 'https://www.google.com/maps/place/acme', domain: 'google.com' },
      ],
    },
  });
  await fixtures.sourceAggregates(tenant, auditId);

  const { body } = await get(tenant, route(tenant), { audit_id: auditId });
  expect(body.owned_citation_rate).toBe(0.5);
  expect(body.citation_totals).toEqual({ citations: 4, owned_citations: 1, owned_share: 0.25 });
  const engines = body.per_engine as Row[];
  expect(engines.map((row) => [row.logical_engine, row.owned_citation_rate])).toEqual([
    ['chatgpt', 0.5],
    ['google_ai_overview', null],
  ]);
  const one = await get(tenant, route(tenant), {
    audit_id: auditId,
    engine: 'google_ai_overview',
  });
  expect(one.body).toMatchObject({
    owned_citation_rate: null,
    counts: { responses: 2, brand_responses: 2, citation_responses: 0 },
  });
  expect(one.body.citation_totals).toBeUndefined();

  const sources = await get(tenant, route(tenant, '/sources'), { audit_id: auditId });
  const items = sources.body.items as Row[];
  expect(items.map((row) => [row.key, row.annotations, row.categories])).toEqual([
    ['', 3, ['unresolved']],
    ['google.com', 1, []],
    ['news.example', 1, []],
  ]);
  const uncited = await get(tenant, route(tenant, '/evidence'), {
    audit_id: auditId,
    outcome: 'uncited',
  });
  const answers = uncited.body.items as Row[];
  expect(answers.map((row) => row.logical_engine)).toEqual(['chatgpt']);
  expect(JSON.stringify(answers)).not.toContain(hiddenId);
});
