import { useState } from 'react';

import { AnswerTranscript } from '@/components/runs/answer-transcript';
import { BrandsRail, CitationsRail, FanoutRail } from '@/components/runs/answer-rail';
import { SourceCards } from '@/components/runs/answer-sources';
import { EvidenceAds } from '@/components/runs/evidence-ads';
import { EvidenceClaims } from '@/components/runs/evidence-claims';
import { AttributesRail, EvidencePerception } from '@/components/runs/evidence-perception';
import { SurfaceEvidence } from '@/components/runs/surface-evidence';
import { AnswerLayout } from '@/components/ui/answer-chat';
import type { ExecutionEvidence } from '@citeladder/contracts';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { answerHighlights } from '@/lib/runs/answer-highlights';
import { answerBrands, answerLinks, answerSources } from '@/lib/runs/answer-transcript';

function countOf(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function answerMeta(evidence: ExecutionEvidence, sourceCount: number): string {
  const parts: string[] = [];
  if (evidence.search === 'used') {
    parts.push('Searched the web');
    if (evidence.search_query_count > 0)
      parts.push(countOf(evidence.search_query_count, 'query', 'queries'));
  } else if (evidence.search === 'not_used') parts.push('No web search');
  parts.push(countOf(sourceCount, 'source', 'sources'));
  return parts.join(' · ');
}

const SURFACE_ABSENCE: Partial<Record<string, string>> = {
  google_ai_overview: 'No AI Overview was shown for this search.',
  google_ai_mode: 'No AI Mode answer was shown for this search.',
};

function transcriptBody(evidence: ExecutionEvidence) {
  const text = evidence.answer_text.trim();
  if (text) return { kind: 'markdown', text } as const;
  const absence = SURFACE_ABSENCE[evidence.logical_engine];
  if (absence && evidence.search_surface_outcome === 'no_ai_overview')
    return { kind: 'note', text: absence } as const;
  return { kind: 'note', text: 'No answer text was captured for this execution.' } as const;
}

export function AnswerEvidence({
  evidence,
  promptText,
  promptId,
  attributes = false,
  highlighted = true,
}: Readonly<{
  evidence: ExecutionEvidence;
  promptText: string | null;
  promptId?: string;
  attributes?: boolean;
  highlighted?: boolean;
}>) {
  const { project } = useProjectScope();
  const [activeSource, setActiveSource] = useState<string | null>(null);
  const brands = answerBrands(evidence, project);
  const sources = answerSources(
    evidence.citations,
    answerLinks(evidence.answer_text, project),
    project,
  );
  return (
    <AnswerLayout
      railLabel="Brands, searches and citations"
      rail={
        <>
          <BrandsRail brands={brands} />
          {attributes ? <AttributesRail perception={evidence.perception} /> : null}
          <FanoutRail evidence={evidence} promptId={promptId} />
          <CitationsRail citations={evidence.citations} />
        </>
      }
      main={
        <>
          <AnswerTranscript
            promptText={promptText}
            engine={evidence.logical_engine}
            meta={answerMeta(evidence, sources.length)}
            body={transcriptBody(evidence)}
            brands={brands}
            sources={sources}
            sourceCards={<SourceCards sources={sources} active={activeSource} />}
            onSource={setActiveSource}
            highlights={highlighted ? answerHighlights(evidence) : []}
          />
          <EvidencePerception perception={evidence.perception} />
          <EvidenceClaims claims={evidence.claims} />
          <EvidenceAds ads={evidence.ads} />
          {evidence.search_surface ? (
            <SurfaceEvidence evidence={evidence.search_surface} engine={evidence.logical_engine} />
          ) : null}
        </>
      }
    />
  );
}
