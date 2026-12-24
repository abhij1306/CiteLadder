import { agentChatDetailSchema, agentRequestSchemas } from '@citeladder/contracts/agent';
import { agentBindings } from '../agent/bindings.ts';
import { agentPolicy } from '../agent/contracts.ts';
import { decideCard } from '../agent/proposal-outcomes.ts';
import { readChat } from '../agent/reads.ts';
import { agentConnectors } from '../config/agent-connectors.ts';
import { readOptionalBody } from '../http/body.ts';
import { definePostRoute } from './define.ts';
import { mapped } from './agent-errors.ts';

const body = agentRequestSchemas({
  ...agentPolicy,
  connectors_max: agentConnectors.connectors.length,
}).decision;
const proposalPath = {
  chat_id: { scalar: { kind: 'uuid' }, required: true },
  message_id: { scalar: { kind: 'uuid' }, required: true },
  index: {
    scalar: { kind: 'int', ge: 0, le: agentPolicy.max_proposals_per_turn - 1 },
    required: true,
  },
} as const;

function decisionRoute(decision: 'confirm' | 'dismiss') {
  return definePostRoute({
    family: 'agent',
    path: `/api/v1/agent/chats/{chat_id}/messages/{message_id}/proposals/{index}/${decision}`,
    capability: 'run',
    params: { path: proposalPath, query: {} },
    body: body.nullable().optional(),
    response: agentChatDetailSchema,
    async handle({ db, config, c }, { path }) {
      const workspaceId = c.get('workspace').workspaceId;
      const input = await readOptionalBody(c, body);
      const viewer = { workspaceId, userId: c.get('user').id };
      const { store } = await agentBindings(db);
      await mapped(() =>
        decideCard(db, config, {
          scope: viewer,
          ref: { chatId: path.chat_id, messageId: path.message_id, index: path.index },
          decision,
          alwaysAllow: decision === 'confirm' && input?.always_allow === true,
          queue: (trx, scope, turn) => store.enqueueWith(trx, scope, turn),
        }),
      );
      return readChat(db, viewer, path.chat_id);
    },
  });
}

export const agentProposalRoutes = [decisionRoute('confirm'), decisionRoute('dismiss')];
