import { agentChatDetailSchema } from '@citeladder/contracts/agent';
import { screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useCallback } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vite-plus/test';

import type { AgentChatDetail, AgentOutput } from '@/lib/api/agent';
import { detail, revision, REV2, skills } from '@/test/agent-chat-fixture';
import { mswServer } from '@/test/msw-server';
import { renderWithProviders } from '@/test/render';

import { ChatConversation, useChatThread } from './chat-thread';

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => mswServer.resetHandlers());
afterAll(() => mswServer.close());

function PolledChat({
  chat,
  onDocument,
}: Readonly<{ chat: AgentChatDetail; onDocument: () => void }>) {
  const thread = useChatThread('workspace', chat);
  const { runActive, revise } = thread;
  const renderOutput = useCallback(
    (output: AgentOutput) => {
      onDocument();
      return (
        <section aria-label="Document" data-run-active={runActive} onInput={() => revise('')}>
          {output.latest_revision.body}
        </section>
      );
    },
    [onDocument, runActive, revise],
  );
  return <ChatConversation thread={thread} detail={chat} renderOutput={renderOutput} />;
}

describe('A polled chat', () => {
  it('leaves an earlier reply’s document unrendered when a fresh detail keeps it', async () => {
    mswServer.use(http.get('/api/v1/agent/skills', () => HttpResponse.json(skills)));
    const first = agentChatDetailSchema.parse(detail(revision(REV2, 2, 'agent', 'Saved result.')));
    const [request, reply] = first.messages;
    let documentRenders = 0;
    const onDocument = () => {
      documentRenders += 1;
    };
    const { rerender } = renderWithProviders(<PolledChat chat={first} onDocument={onDocument} />, {
      entitlement: { grants: ['agent'] },
    });
    await screen.findByText(/^Skill: /);
    expect(screen.getByRole('region', { name: 'Document' })).toHaveTextContent('Saved result.');
    const before = documentRenders;
    rerender(
      <PolledChat
        chat={{
          ...first,
          messages: [
            request!,
            reply!,
            {
              ...request!,
              id: '77777777-7777-4777-8777-777777777773',
              sequence: 3,
              content: 'And the title?',
            },
          ],
        }}
        onDocument={onDocument}
      />,
    );
    await screen.findByText('And the title?');
    expect(documentRenders).toBe(before);
  });
});
