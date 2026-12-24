import { expect, it } from 'vitest';

import { queuedTurnToStart } from '@/lib/agent/run-state';
import { agentChatDetailSchema } from '@citeladder/contracts/agent';
import { pageChatPhases } from '@/test/agent-chat-fixture';

const SENDER = '00000000-0000-4000-8000-000000000001';
const TEAMMATE = '00000000-0000-4000-8000-000000000002';
const { fetched } = pageChatPhases('Done.');
const RUN = fetched.latest_run.id;
const CREATED = Date.parse('2026-12-01T10:00:00Z');

function detail(status: string, page: 'read' | 'none', sender: string | null = SENDER) {
  return agentChatDetailSchema.parse({
    ...fetched,
    page_fetch: page === 'read' ? fetched.page_fetch : null,
    latest_run: {
      ...fetched.latest_run,
      status,
      requested_by: sender,
      created_at: new Date(CREATED).toISOString(),
    },
  });
}
const started = (chat: ReturnType<typeof detail>, userId: string, waitedMs: number) =>
  queuedTurnToStart(chat, { userId, readAt: CREATED + waitedMs });

it('starts a queued turn when its page is read, or once nothing has started it for a while', () => {
  expect(started(detail('queued', 'read'), SENDER, 0)).toBe(RUN);
  expect(started(detail('queued', 'none'), SENDER, 19_999)).toBeNull();
  expect(started(detail('queued', 'none'), SENDER, 20_000)).toBe(RUN);
  expect(started(detail('running', 'none'), SENDER, 60_000)).toBeNull();
});

it('never starts a turn another member sent, however long it has waited', () => {
  expect(started(detail('queued', 'read'), TEAMMATE, 0)).toBeNull();
  expect(started(detail('queued', 'none'), TEAMMATE, 60_000)).toBeNull();
  expect(started(detail('queued', 'none', null), TEAMMATE, 60_000)).toBeNull();
});
