import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, expect, it } from 'vite-plus/test';

import { mswServer } from '@/test/msw-server';
import { makeProject } from '@/test/fixtures/project';
import { projectScope, renderWithProviders } from '@/test/render';

import { ChatScreen } from './chat-screen';
import { CHAT, PROJECT, REV1, detail, revision, skills } from '@/test/agent-chat-fixture';

const ME = '00000000-0000-4000-8000-000000000001';
const SOMEONE = '00000000-0000-4000-8000-0000000000f2';

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => mswServer.resetHandlers());
afterAll(() => mswServer.close());

function cardChat(outcome: 'open' | 'executed', requestedBy = ME) {
  const chat = detail(revision(REV1, 1, 'agent', 'Body.'));
  chat.messages[1]!.proposals = [
    {
      kind: 'connector',
      index: 0,
      connector: 'Notion',
      tool: 'notion-create-pages',
      title: 'Create pages',
      rows: [{ label: 'pages', value: '[{"title":"Launch notes"}]' }],
      requested_by: requestedBy,
      outcome,
    },
  ];
  return chat;
}

function renderChat() {
  return renderWithProviders(
    <Routes>
      <Route path="/agent/chats/:chatId" element={<ChatScreen />} />
    </Routes>,
    {
      initialEntries: [`/agent/chats/${CHAT}`],
      entitlement: { grants: ['agent'] },
      projectSelection: {
        ...projectScope(makeProject({ id: PROJECT }), 'member'),
        activeProjectId: PROJECT,
        status: 'ready',
      },
    },
  );
}

it('approves a connector write with "always allow" ticked, sending the tick and showing it approved', async () => {
  const bodies: unknown[] = [];
  mswServer.use(
    http.get('/api/v1/agent/skills', () => HttpResponse.json(skills)),
    http.get(`/api/v1/agent/chats/${CHAT}`, () =>
      HttpResponse.json(cardChat(bodies.length ? 'executed' : 'open')),
    ),
    http.post(
      `/api/v1/agent/chats/${CHAT}/messages/:message/proposals/:index/confirm`,
      async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(cardChat('executed'));
      },
    ),
  );
  const user = userEvent.setup();
  renderChat();

  const card = await screen.findByRole('region', { name: 'Create pages' });
  expect(card).toHaveTextContent('[{"title":"Launch notes"}]');
  await user.click(
    within(card).getByRole('checkbox', { name: 'Always allow Create pages in Notion' }),
  );
  await user.click(within(card).getByRole('button', { name: 'Approve' }));

  expect(await screen.findByText('Approved in Notion')).toBeVisible();
  expect(bodies).toEqual([{ always_allow: true }]);
  expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
});

it("shows another member's connector write without Approve, since it runs on their account", async () => {
  mswServer.use(
    http.get('/api/v1/agent/skills', () => HttpResponse.json(skills)),
    http.get(`/api/v1/agent/chats/${CHAT}`, () => HttpResponse.json(cardChat('open', SOMEONE))),
  );
  renderChat();

  const card = await screen.findByRole('region', { name: 'Create pages' });
  expect(card).toHaveTextContent('Only the member who asked can approve it.');
  expect(within(card).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  expect(within(card).queryByRole('checkbox')).not.toBeInTheDocument();
});
