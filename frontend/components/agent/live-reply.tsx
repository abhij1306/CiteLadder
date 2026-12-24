import { memo } from 'react';

import { Disclosure } from '@/components/ui/disclosure';
import { Text } from '@/components/ui/typography';
import type { LiveTurn } from '@/lib/agent/live-turns';
import { AGENT_STREAM_REPAINT_MS } from '@/lib/config/agent';
import { useAdaptiveThrottle } from '@/lib/use-adaptive-throttle';
import { useAgentTrustedLinks } from '@/lib/agent/trusted-links';
import type { TrustedLinks } from '@/lib/markdown/safe-url';
import { ContentMarkdown } from '@/lib/markdown/markdown';
import { DraftSheet } from '@/components/ui/draft-sheet';

export function LiveReply({ live: latest }: Readonly<{ live: LiveTurn | undefined }>) {
  const live = useAdaptiveThrottle(latest, AGENT_STREAM_REPAINT_MS);
  const trustedLinks = useAgentTrustedLinks();
  if (!live) return null;
  const { thinking, reply, document } = live;
  const thought = thinking
    .map((segment) => segment.text)
    .filter(Boolean)
    .join('\n\n');
  return (
    <>
      {thought ? (
        <Disclosure title="Thinking">
          <Text as="p" variant="caption" wrap="pre">
            {thought}
          </Text>
        </Disclosure>
      ) : null}
      {reply.map((segment) =>
        segment.text ? (
          <ReplySegment key={segment.ordinal} text={segment.text} trustedLinks={trustedLinks} />
        ) : null,
      )}
      {document?.body ? (
        <LiveDocument title={document.title} body={document.body} trustedLinks={trustedLinks} />
      ) : null}
    </>
  );
}

const ReplySegment = memo(function ReplySegment({
  text,
  trustedLinks,
}: Readonly<{ text: string; trustedLinks: TrustedLinks }>) {
  return <ContentMarkdown markdown={text} density="compact" trustedLinks={trustedLinks} />;
});

const LiveDocument = memo(function LiveDocument({
  title,
  body,
  trustedLinks,
}: Readonly<{ title: string | null; body: string; trustedLinks: TrustedLinks }>) {
  return (
    <section aria-label={title ? `Writing ${title}` : 'Writing the document'} className="min-w-0">
      <DraftSheet as="div" state="draft" marker="Draft · writing">
        {title ? (
          <Text as="h2" variant="heading">
            {title}
          </Text>
        ) : null}
        <ContentMarkdown markdown={body} trustedLinks={trustedLinks} />
      </DraftSheet>
    </section>
  );
});
