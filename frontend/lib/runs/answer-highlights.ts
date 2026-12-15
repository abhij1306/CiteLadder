import type { ExecutionEvidence } from '@citeladder/contracts';
import type { Highlight } from '@/lib/markdown/highlight';

export function answerHighlights(evidence: ExecutionEvidence): Highlight[] {
  if (!evidence.answer_text.trim()) return [];
  const perceived = evidence.perception.flatMap((entity) =>
    entity.state === 'classified'
      ? entity.aspects.map((aspect): Highlight => ({ text: aspect.quote, tone: aspect.polarity }))
      : [],
  );
  const checked = evidence.claims.flatMap((claim): Highlight[] => {
    if (claim.verdict === 'supported') return [{ text: claim.quote, tone: 'positive' }];
    if (claim.verdict === 'contradicted') return [{ text: claim.quote, tone: 'negative' }];
    return [];
  });
  return [...perceived, ...checked];
}
