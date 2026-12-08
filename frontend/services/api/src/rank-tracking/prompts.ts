import { rankDeviceSchema } from '@citeladder/contracts/rank-tracking';
import { z } from 'zod';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import type { ProjectScope as Scope } from '../projects/brand-profile.ts';
import type { Market } from '../projects/markets.ts';
import { activeKeywords } from './keywords.ts';

const rt = policy.rank_tracking;

export type FrozenPrompt = {
  id: string | null;
  text: string;
  theme: string;
  topic_id: string | null;
  topic_name: string | null;
  intent: string;
  buyer_stage: string;
  prompt_intent: string;
  persona: string | null;
  cohort: string;
  generation_evidence: unknown;
};

const rankEvidenceSchema = z.object({
  rank: z.object({ keyword_id: z.uuid(), device: rankDeviceSchema }),
});

export function rankEvidence(evidence: unknown) {
  const parsed = rankEvidenceSchema.safeParse(evidence);
  return parsed.success ? parsed.data.rank : null;
}

export function rankSearch(prompt: Pick<FrozenPrompt, 'generation_evidence'>) {
  const rank = rankEvidence(prompt.generation_evidence);
  return rank ? { device: rank.device, request_settings: { depth: rt.serp_depth } } : {};
}

export async function rankPrompts(
  db: Database,
  scope: Scope,
  market: Market,
): Promise<FrozenPrompt[]> {
  const rows = await activeKeywords(db, scope)
    .select(['id', 'keyword', 'device'])
    .where('market_id', 'is not distinct from', market.id)
    .orderBy('created_at')
    .orderBy('keyword_key')
    .orderBy('id')
    .limit(rt.max_keywords)
    .execute();
  return rows.map((row) => ({
    id: null,
    text: row.keyword,
    theme: '',
    topic_id: null,
    topic_name: null,
    intent: '',
    buyer_stage: '',
    prompt_intent: '',
    cohort: rt.cohort,
    persona: null,
    generation_evidence: {
      rank: { keyword_id: row.id, device: rankDeviceSchema.parse(row.device) },
    },
  }));
}
