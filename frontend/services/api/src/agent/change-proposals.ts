import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  agentDeclarationProposalSchema,
  agentStepSchema,
  type AgentProposal,
} from '@citeladder/contracts/agent';
import type { Actor } from '../auth/actor.ts';
import { findWorkspaceMember } from '../auth/workspace.ts';
import { changePreviewSchema, plural, type ChangePreview } from '../changes/kind.ts';
import {
  CHANGE_KINDS,
  changeKinds,
  kindLines,
  memberOf,
  type ChangeKind,
} from '../changes/kinds.ts';
import { policy, type ServiceConfig } from '../config.ts';
import { connectorById } from '../config/agent-connectors.ts';
import type { Database } from '../db/database.ts';
import { ApiError, notFound } from '../errors.ts';
import { argumentProblem } from '../mcp/tools.ts';
import type { BuiltinOutcome } from './builtin-tools.ts';
import { payloadShape } from './payload-shape.ts';
import { agentPolicy, type Scope } from './contracts.ts';
import { stepText } from './sources.ts';
import type { TurnState } from './turn-budget.ts';

export const PROPOSE_CHANGE = 'propose_change';

const NOT_PROPOSED = ['declare_implemented'] as const satisfies readonly ChangeKind[];
export type AgentChangeKind = Exclude<ChangeKind, (typeof NOT_PROPOSED)[number]>;
const notProposed = memberOf(NOT_PROPOSED);
export const AGENT_CHANGE_KINDS = CHANGE_KINDS.filter(
  (kind): kind is AgentChangeKind => !notProposed(kind),
);
export const isAgentChangeKind = memberOf(AGENT_CHANGE_KINDS);

const previewRows = changePreviewSchema.shape.rows;
const connectorProposalSchema = z.strictObject({
  kind: z.literal('connector'),
  connector: z.string(),
  tool: z.string(),
  title: z.string(),
  user_id: z.uuid(),
  arguments: z.record(z.string(), z.json()),
  rows: previewRows,
});
export type ConnectorProposal = z.infer<typeof connectorProposalSchema>;

const storedProposalSchema = z.discriminatedUnion('kind', [
  agentDeclarationProposalSchema,
  connectorProposalSchema,
  z.strictObject({
    kind: z.literal('change'),
    change: z.string(),
    payload: z.json(),
    preview: changePreviewSchema,
  }),
]);
export type StoredProposal = z.infer<typeof storedProposalSchema>;
export const OUTDATED_CARD =
  'This card was made before cards listed everything they change, so it can no longer be confirmed. Ask the Agent to propose the change again.';
export const storedProposals = z.array(storedProposalSchema);

export type StoredCards = Readonly<{ proposals: unknown; steps: unknown }>;
export function storedCards({ proposals, steps }: StoredCards) {
  const full = new Set(
    z
      .array(agentStepSchema)
      .parse(steps)
      .flatMap((step) => (step.kind === 'change' ? [step.full_card] : [])),
  );
  return storedProposals
    .parse(proposals)
    .map((proposal, index) => ({ proposal, listsAll: full.has(index) }));
}

export const proposeChangeArguments = z.strictObject({
  kind: z.enum(AGENT_CHANGE_KINDS).describe('The kind of change, from the list above.'),
  payload: z
    .record(z.string(), z.json())
    .optional()
    .describe(
      'The change itself, in its kind’s shape. Omit it to get the shape; nothing is proposed.',
    ),
});

export const PROPOSE_CHANGE_DESCRIPTION = [
  'Propose one change to the project’s data for the person to confirm: the app shows it as a card under your reply, and only their click makes it, as them. Propose only what the person asked for or agreed to; use ids from your reads. A paid change spends nothing until the click. Each call is checked as a dry run: a refusal tells you what to correct. To learn a kind’s payload shape, call with the kind alone; a payload that does not fit is refused with the shape.',
  'Kinds, by area:',
  ...kindLines(isAgentChangeKind),
].join('\n');

export async function memberActor(
  db: Database,
  scope: Pick<Scope, 'workspaceId' | 'userId'>,
  lock?: 'share',
): Promise<Actor> {
  const member = await findWorkspaceMember(db, scope.userId, scope.workspaceId, lock);
  if (!member) throw notFound('Workspace');
  return {
    kind: 'member',
    workspaceId: scope.workspaceId,
    userId: scope.userId,
    role: member.role,
    scopes: 'all',
  };
}

export function proposalLimit(state: Pick<TurnState, 'proposals'>): BuiltinOutcome | null {
  if (state.proposals.length < agentPolicy.max_proposals_per_turn) return null;
  return {
    ok: false,
    text: `At most ${agentPolicy.max_proposals_per_turn} changes can be proposed in one turn. Reply now; the person can ask for more.`,
  };
}

export function previewTooLong(rows: ChangePreview['rows']): string | null {
  const { proposal_preview_rows_max: rowsMax, proposal_preview_max_chars: charsMax } = agentPolicy;
  const chars = rows.reduce((sum, row) => sum + row.label.length + row.value.length, 0);
  if (rows.length <= rowsMax && chars <= charsMax) return null;
  return `This is too much for one card: ${rows.length} rows and ${chars} characters, of at most ${rowsMax} and ${charsMax}. The person must be able to read everything they confirm. Split it into smaller changes, or point them to the page in the app where they can do it themselves.`;
}

function refusal(error: unknown): BuiltinOutcome {
  if (error instanceof z.ZodError) return { ok: false, text: argumentProblem(error) };
  if (error instanceof ApiError && error.code === policy.workspaces.forbidden_code)
    return {
      ok: false,
      text: 'The person’s role cannot make this change. Tell them instead of proposing it.',
    };
  if (error instanceof ApiError && error.status >= 400 && error.status < 500)
    return {
      ok: false,
      text: `This change would be refused now: ${error.message.replace(/\.$/u, '')}. Correct it, or tell the person why it cannot be made.`,
    };
  throw error;
}

export async function proposeChange(
  db: Database,
  config: ServiceConfig,
  { scope, state }: { scope: Scope; state: Pick<TurnState, 'proposals' | 'steps'> },
  input: unknown,
): Promise<BuiltinOutcome> {
  const parsed = proposeChangeArguments.safeParse(input);
  if (!parsed.success) return { ok: false, text: argumentProblem(parsed.error) };
  const { kind, payload: proposed } = parsed.data;
  const entry = changeKinds[kind];
  if (proposed === undefined)
    return {
      ok: true,
      text: `Nothing proposed. The ${kind} payload is ${payloadShape(entry.proposal)}`,
    };
  const full = proposalLimit(state);
  if (full) return full;
  const checked = entry.proposal.safeParse(proposed);
  if (!checked.success)
    return {
      ok: false,
      text: `${argumentProblem(checked.error)}. The ${kind} payload is ${payloadShape(entry.proposal)}`,
    };
  const context = { db, config, workspaceId: scope.workspaceId, projectId: scope.projectId };
  const change = { id: randomUUID(), projectId: scope.projectId };
  let staged;
  try {
    staged = await entry.stage(context, await memberActor(db, scope), change, proposed);
  } catch (error) {
    return refusal(error);
  }
  const long = previewTooLong(staged.preview.rows);
  if (long) return { ok: false, text: long };
  const filled = proposalLimit(state);
  if (filled) return filled;
  state.proposals.push({
    kind: 'change',
    change: kind,
    payload: z.json().parse(staged.payload),
    preview: staged.preview,
  });
  state.steps.push({
    kind: 'change',
    label: stepText(staged.preview.title),
    full_card: state.proposals.length - 1,
  });
  const job = staged.preview.opens
    ? ' Once confirmed it starts and runs on its own; nothing waits for it.'
    : '';
  return {
    ok: true,
    text: `Proposed: a card under your reply shows “${staged.preview.title}”. Nothing has changed until the person confirms it.${job} Reply briefly; never say it is done.`,
  };
}

type Outcome = { proposal_index: number; state: string; reason: string | null };

function rowValue(value: unknown) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

export const inputRows = (input: ConnectorProposal['arguments']) =>
  Object.entries(input).map(([label, value]) => ({ label, value: rowValue(value) }));

export function teammateRow(row: Readonly<{ label: string; value: string }>) {
  const hidden = row.value.length - agentPolicy.teammate_input_max_chars;
  if (hidden <= 0) return row;
  const shown = row.value.slice(0, agentPolicy.teammate_input_max_chars);
  return {
    label: row.label,
    value: `${shown}… (${plural(hidden, 'more character')}, shown only to the member who asked)`,
  };
}

type ChangeProposal = Extract<StoredProposal, { kind: 'change' }>;

function changeState(
  proposal: ChangeProposal,
  row: Readonly<{ listsAll: boolean; decision?: 'executed' | 'dismissed'; refusal?: string }>,
) {
  if (row.decision && isAgentChangeKind(proposal.change))
    return { outcome: row.decision, refusal: null };
  if (!row.decision && !row.listsAll)
    return { outcome: 'unavailable' as const, refusal: OUTDATED_CARD };
  return isAgentChangeKind(proposal.change)
    ? { outcome: 'open' as const, refusal: row.refusal ?? null }
    : { outcome: 'unavailable' as const, refusal: null };
}

export function proposalViews(
  stored: StoredCards,
  outcomes: readonly Outcome[],
  viewer: Pick<Scope, 'userId'>,
): AgentProposal[] {
  const decided = new Map<number, 'executed' | 'dismissed'>();
  const refused = new Map<number, string>();
  for (const row of outcomes)
    if (row.state === 'executed' || row.state === 'dismissed')
      decided.set(row.proposal_index, row.state);
    else if (row.state === 'refused' && row.reason) refused.set(row.proposal_index, row.reason);
    else refused.delete(row.proposal_index);
  return storedCards(stored).map(({ proposal, listsAll }, index): AgentProposal => {
    if (proposal.kind === 'declaration') return proposal;
    if (proposal.kind === 'connector') {
      const connector = connectorById(proposal.connector);
      return {
        kind: 'connector',
        index,
        connector: connector?.name ?? proposal.connector,
        tool: proposal.tool,
        title: proposal.title,
        rows:
          proposal.user_id === viewer.userId
            ? inputRows(proposal.arguments)
            : inputRows(proposal.arguments).map(teammateRow),
        requested_by: proposal.user_id,
        outcome: connector ? (decided.get(index) ?? 'open') : 'unavailable',
      };
    }
    const { title, rows, spend, opens } = proposal.preview;
    const state = changeState(proposal, {
      listsAll,
      decision: decided.get(index),
      refusal: refused.get(index),
    });
    return { kind: 'change', index, title, rows, spend, opens, ...state };
  });
}
