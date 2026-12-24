import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, expect, it } from 'vite-plus/test';

import { mswServer } from '@/test/msw-server';
import { makeProject } from '@/test/fixtures/project';
import { projectScope, renderWithProviders, type TestRole } from '@/test/render';

import { ChatScreen } from './chat-screen';
import { CHAT, PROJECT, REV1, detail, revision, skills } from '@/test/agent-chat-fixture';

beforeAll(() => mswServer.listen({ onUnhandledFrame: 'error' }));
afterEach(() => mswServer.resetHandlers());
afterAll(() => mswServer.close());

const AUDIT_ROWS = [{ label: 'Engines', value: 'chatgpt, perplexity', flagged: false }];

function proposedChat(
  outcome: 'open' | 'executed' | 'dismissed' | 'unavailable',
  refusal: string | null = null,
  rows = AUDIT_ROWS,
) {
  const chat = detail(revision(REV1, 1, 'agent', 'Body.'));
  chat.messages[1]!.proposals = [
    {
      kind: 'change',
      index: 0,
      title: 'Launch an audit',
      rows,
      spend: 'Up to 40 prompt runs, in at most 80 provider attempts',
      opens: { label: 'Open Runs', path: '/runs' },
      outcome,
      refusal,
    },
  ];
  return chat;
}

function renderChat(role: TestRole) {
  return renderWithProviders(
    <Routes>
      <Route path="/agent/chats/:chatId" element={<ChatScreen />} />
    </Routes>,
    {
      initialEntries: [`/agent/chats/${CHAT}`],
      projectSelection: {
        ...projectScope(makeProject({ id: PROJECT }), role),
        activeProjectId: PROJECT,
        status: 'ready',
      },
    },
  );
}

it('confirms a proposed change once through its message and index, keeping it confirmable after a refusal', async () => {
  const open = proposedChat('open');
  const message = open.messages[1]!.id;
  const confirms: string[] = [];
  mswServer.use(
    http.get('/api/v1/agent/skills', () => HttpResponse.json(skills)),
    http.get(`/api/v1/agent/chats/${CHAT}`, () =>
      HttpResponse.json(confirms.length === 2 ? proposedChat('executed') : open),
    ),
    http.post(`/api/v1/agent/chats/${CHAT}/messages/:message/proposals/:index/confirm`, (info) => {
      confirms.push(`${String(info.params.message)}/${String(info.params.index)}`);
      return confirms.length === 1
        ? HttpResponse.json(
            {
              error: {
                message: 'Every enabled prompt here is beyond your plan’s prompt limit',
                code: 'validation_error',
              },
            },
            { status: 422 },
          )
        : HttpResponse.json(proposedChat('executed'));
    }),
  );
  const user = userEvent.setup();
  renderChat('member');

  const card = await screen.findByRole('region', { name: 'Launch an audit' });
  expect(card).toHaveTextContent('Up to 40 prompt runs, in at most 80 provider attempts');
  await user.click(within(card).getByRole('button', { name: 'Confirm' }));
  expect(await within(card).findByText(/beyond your plan’s prompt limit/u)).toBeVisible();
  await user.click(within(card).getByRole('button', { name: 'Confirm' }));

  const done = await screen.findByText('Done');
  expect(done.closest('section')).toHaveTextContent('Launch an audit');
  expect(done.closest('section')).toHaveFocus();
  expect(screen.getByRole('link', { name: 'Open Runs' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
  expect(confirms).toEqual([`${message}/0`, `${message}/0`]);
});

it('shows a Viewer the proposed change without Confirm', async () => {
  mswServer.use(
    http.get('/api/v1/agent/skills', () => HttpResponse.json(skills)),
    http.get(`/api/v1/agent/chats/${CHAT}`, () => HttpResponse.json(proposedChat('open'))),
  );
  renderChat('viewer');

  const card = await screen.findByRole('region', { name: 'Launch an audit' });
  expect(card).toHaveTextContent('Editors only.');
  expect(within(card).queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
});

it('shows the last refused confirm after a reload, and moves focus to the dismissed card', async () => {
  const reason = 'Add at least one offering before generating prompts';
  let dismissed = false;
  mswServer.use(
    http.get('/api/v1/agent/skills', () => HttpResponse.json(skills)),
    http.get(`/api/v1/agent/chats/${CHAT}`, () =>
      HttpResponse.json(dismissed ? proposedChat('dismissed') : proposedChat('open', reason)),
    ),
    http.post(`/api/v1/agent/chats/${CHAT}/messages/:message/proposals/:index/dismiss`, () => {
      dismissed = true;
      return HttpResponse.json(proposedChat('dismissed'));
    }),
  );
  const user = userEvent.setup();
  renderChat('member');

  const card = await screen.findByRole('region', { name: 'Launch an audit' });
  expect(card).toHaveTextContent(`The last confirm was refused: ${reason}`);
  await user.click(within(card).getByRole('button', { name: 'Dismiss' }));

  const declined = await screen.findByText('Dismissed');
  const sheet = declined.closest('section');
  expect(sheet).toHaveFocus();
  expect(sheet).not.toHaveTextContent('Up to 40 prompt runs');
  expect(within(sheet!).queryByRole('button')).not.toBeInTheDocument();
});

it('marks a card whose proposal is gone as no longer available', async () => {
  mswServer.use(
    http.get('/api/v1/agent/skills', () => HttpResponse.json(skills)),
    http.get(`/api/v1/agent/chats/${CHAT}`, () => HttpResponse.json(proposedChat('open'))),
    http.post(`/api/v1/agent/chats/${CHAT}/messages/:message/proposals/:index/confirm`, () =>
      HttpResponse.json({ error: { message: 'Not found', code: 'not_found' } }, { status: 404 }),
    ),
  );
  const user = userEvent.setup();
  renderChat('member');

  const card = await screen.findByRole('region', { name: 'Launch an audit' });
  expect(card).not.toHaveTextContent('No longer available');
  await user.click(within(card).getByRole('button', { name: 'Confirm' }));

  expect(await within(card).findByText('No longer available')).toBeVisible();
  expect(within(card).queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument();
});

it('highlights prompts that match nothing in the project and lists many rows', async () => {
  const rows = [
    { label: 'Prompt set', value: 'AI Visibility', flagged: false },
    { label: 'Prompt', value: 'Cheapest flights to Lisbon', flagged: true },
    ...['Best trail shoes', 'Best road shoes', 'Best racing flats', 'Best socks'].map((value) => ({
      label: 'Prompt',
      value,
      flagged: false,
    })),
  ];
  mswServer.use(
    http.get('/api/v1/agent/skills', () => HttpResponse.json(skills)),
    http.get(`/api/v1/agent/chats/${CHAT}`, () =>
      HttpResponse.json(proposedChat('open', null, rows)),
    ),
  );
  renderChat('member');

  const card = await screen.findByRole('region', { name: 'Launch an audit' });
  expect(card).toHaveTextContent(
    'Highlighted prompts don’t match this brand’s products or topics. Check them before you confirm.',
  );
  const check = within(card).getByText('Check');
  expect(check.closest('div')).toHaveTextContent('Cheapest flights to Lisbon');
  expect(card.querySelector('[data-fact-list]')).toHaveAttribute('data-fact-list', 'detail');
});

it('offers no toggle when every row of a long list already shows', async () => {
  const rows = Array.from({ length: 27 }, (_, index) => ({
    label: 'Prompt',
    value: `Which flight suits traveller ${index}?`,
    flagged: true,
  }));
  mswServer.use(
    http.get('/api/v1/agent/skills', () => HttpResponse.json(skills)),
    http.get(`/api/v1/agent/chats/${CHAT}`, () =>
      HttpResponse.json(proposedChat('open', null, rows)),
    ),
  );
  renderChat('member');

  const card = await screen.findByRole('region', { name: 'Launch an audit' });
  expect(within(card).getByText('Which flight suits traveller 15?')).toBeVisible();
  expect(within(card).queryByRole('button', { name: /rows/u })).toBeNull();
});

it('says how many rows and characters are hidden and shows all of them on request', async () => {
  const rows = [
    ...Array.from({ length: 40 }, (_, index) => ({
      label: 'Prompt',
      value: `Which shoe suits runner ${index}?`,
      flagged: index === 25,
    })),
    {
      label: 'Undo',
      value: `${'Read this first. '.repeat(60)}It cannot be undone.`,
      flagged: false,
    },
  ];
  mswServer.use(
    http.get('/api/v1/agent/skills', () => HttpResponse.json(skills)),
    http.get(`/api/v1/agent/chats/${CHAT}`, () =>
      HttpResponse.json(proposedChat('open', null, rows)),
    ),
  );
  const user = userEvent.setup();
  renderChat('member');

  const card = await screen.findByRole('region', { name: 'Launch an audit' });
  expect(within(card).getByText('Which shoe suits runner 25?')).toBeVisible();
  expect(within(card).queryByText('Which shoe suits runner 20?')).not.toBeInTheDocument();
  await user.click(
    within(card).getByRole('button', { name: 'Show all 42 rows, 25 hidden', expanded: false }),
  );
  expect(within(card).getByText('Which shoe suits runner 20?')).toBeVisible();
  const text = within(card).getByRole('button', { name: 'Show all 1,040 characters' });
  await user.click(text);
  expect(within(card).getByRole('button', { name: 'Show less' })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
});

it('shows short values in full and marks characters that are normally invisible', async () => {
  const rows = [{ label: 'Domain', value: 'acme\u200B-shoes.example', flagged: false }];
  mswServer.use(
    http.get('/api/v1/agent/skills', () => HttpResponse.json(skills)),
    http.get(`/api/v1/agent/chats/${CHAT}`, () =>
      HttpResponse.json(proposedChat('open', null, rows)),
    ),
  );
  renderChat('member');

  const card = await screen.findByRole('region', { name: 'Launch an audit' });
  expect(card).toHaveTextContent('acme[U+200B]-shoes.example');
  expect(card).toHaveTextContent('mark characters that are normally invisible');
  expect(card.querySelector('[data-fact-list]')).toHaveAttribute('data-fact-list', 'detail');
});

it('says why a card made before an update can no longer be confirmed', async () => {
  const reason = 'Ask for it again to see the full card.';
  mswServer.use(
    http.get('/api/v1/agent/skills', () => HttpResponse.json(skills)),
    http.get(`/api/v1/agent/chats/${CHAT}`, () =>
      HttpResponse.json(proposedChat('unavailable', reason)),
    ),
  );
  renderChat('member');

  const card = await screen.findByRole('region', { name: 'Launch an audit' });
  expect(card).toHaveTextContent('No longer available');
  expect(card).toHaveTextContent(reason);
  expect(within(card).queryByRole('button')).not.toBeInTheDocument();
});
