import {
  AssistantMessage,
  ChatThread,
  CitationChip,
  MentionChip,
  UserMessage,
} from '@/components/ui/answer-chat';
import { BrandMark } from '@/components/ui/brand-mark';
import { EngineBrandMark } from '@/components/ui/engine-mark';
import { Text } from '@/components/ui/typography';
import type { ReactNode } from 'react';

import type { Highlight } from '@/lib/markdown/highlight';
import { ContentMarkdown, type LinkChip, type PhraseChip } from '@/lib/markdown/markdown';
import { useEngineCatalog } from '@/lib/providers/engines';
import { safeCitationUrl, type AnswerBrand, type AnswerSource } from '@/lib/runs/answer-transcript';

const listItemBlock = /^ {0,3}(?:[-*+] |\d+[.)] )/;
const structuralBlock = /^ {0,3}(?:#{1,6} |[-*+] |\d+[.)] |>|```|~~~|\|)/;
const indentedBlock = /^(?: {4}|\t)/;
const sentenceEnd = /[.!?:;\])}"'…](?:[*_~]+)?$/;
const punctuationOnly = /^[,.;:!?)\]}]+(?:[*_~]+)?$/;
const commaFragment = /^,\s/;
const sentenceFragment = /^(?:\p{Ll}|\+\d)/u;

function joinsWithoutSpace(previous: string, block: string, content: string): boolean {
  return (
    listItemBlock.test(previous) &&
    !indentedBlock.test(block) &&
    (punctuationOnly.test(content) || commaFragment.test(content))
  );
}

function joinsWithSpace(previous: string, block: string, content: string): boolean {
  return (
    listItemBlock.test(previous) &&
    !indentedBlock.test(block) &&
    !structuralBlock.test(block) &&
    !sentenceEnd.test(previous) &&
    !sentenceEnd.test(content) &&
    sentenceFragment.test(content)
  );
}

export function normalizeEvidenceMarkdown(markdown: string): string {
  const blocks = markdown
    .replaceAll('\r\n', '\n')
    .split(/\n{2,}/)
    .map((block) => block.trimEnd())
    .filter((block) => block.trim());
  const normalized: string[] = [];

  for (const block of blocks) {
    const previous = normalized.at(-1);
    if (!previous) {
      normalized.push(block);
      continue;
    }
    const blockContent = block.trimStart();
    if (joinsWithoutSpace(previous, block, blockContent)) {
      normalized[normalized.length - 1] = `${previous}${blockContent}`;
      continue;
    }
    if (joinsWithSpace(previous, block, blockContent)) {
      normalized[normalized.length - 1] = `${previous} ${blockContent}`;
      continue;
    }
    normalized.push(block);
  }

  return normalized.join('\n\n');
}

function brandChips(brands: readonly AnswerBrand[]): PhraseChip[] {
  const seen = new Set<string>();
  return brands.flatMap(({ position, ...brand }) =>
    position === null
      ? []
      : brand.phrases.flatMap((text) => {
          const key = text.trim().toLowerCase();
          if (!key || seen.has(key)) return [];
          seen.add(key);
          const mark = (
            <BrandMark
              name={brand.name}
              logoUrl={brand.logoUrl}
              websiteUrl={brand.websiteUrl}
              placement="inline"
            />
          );
          const render = (matched: ReactNode) => (
            <MentionChip
              data-brand-chip={brand.name}
              position={position}
              mark={mark}
              you={brand.you}
            >
              {matched}
            </MentionChip>
          );
          return [{ text, render }];
        }),
  );
}

function sourceLinks(
  sources: readonly AnswerSource[],
  onSource: (key: string | null) => void,
): LinkChip {
  const byHref = new Map(sources.flatMap((source) => (source.href ? [[source.href, source]] : [])));
  return (href, children) => {
    const safe = safeCitationUrl(href);
    const source = safe ? byHref.get(safe) : undefined;
    if (!source) return null;
    const mark = (
      <BrandMark
        name={source.domain || source.url}
        websiteUrl={source.href}
        placement="inline"
        entity="site"
      />
    );
    return (
      <CitationChip
        data-source-chip={source.domain}
        href={source.href}
        mark={mark}
        you={source.you}
        onActive={(active) => onSource(active ? source.key : null)}
      >
        {children}
      </CitationChip>
    );
  };
}

export function AnswerTranscript({
  promptText,
  engine,
  meta,
  body,
  brands,
  sources,
  sourceCards,
  onSource,
  highlights,
}: Readonly<{
  promptText: string | null;
  engine: string;
  meta: string;
  body: Readonly<{ kind: 'markdown'; text: string }> | Readonly<{ kind: 'note'; text: string }>;
  brands: readonly AnswerBrand[];
  sources: readonly AnswerSource[];
  sourceCards: ReactNode;
  onSource: (key: string | null) => void;
  highlights: readonly Highlight[];
}>) {
  const engineLabel = useEngineCatalog().label(engine);
  const markdown = body.kind === 'markdown';
  return (
    <ChatThread label="Conversation">
      {promptText ? (
        <UserMessage>
          <span className="sr-only">You asked: </span>
          {promptText}
        </UserMessage>
      ) : null}
      <AssistantMessage
        identity={
          <>
            <EngineBrandMark engine={engine} />
            {engineLabel}
          </>
        }
        meta={meta}
      >
        {sourceCards}
        {markdown ? (
          <ContentMarkdown
            density="compact"
            markdown={normalizeEvidenceMarkdown(body.text)}
            highlights={highlights}
            chips={brandChips(brands)}
            linkChip={sourceLinks(sources, onSource)}
          />
        ) : (
          <Text as="p" variant="description">
            {body.text}
          </Text>
        )}
      </AssistantMessage>
    </ChatThread>
  );
}
