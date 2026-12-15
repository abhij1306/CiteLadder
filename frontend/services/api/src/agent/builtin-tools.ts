import { z } from 'zod';
import { policy } from '../config.ts';
import { argumentProblem } from '../mcp/tools.ts';
import type { ConversationTool } from '../models/conversation.ts';
import { compareText } from '../text-order.ts';
import {
  outputSchema,
  type OutputBounds,
  type OutputPayload,
  type Skill,
  type SkillCatalog,
} from './contracts.ts';
import {
  PROPOSE_CHANGE,
  PROPOSE_CHANGE_DESCRIPTION,
  proposeChangeArguments,
} from './change-proposals.ts';
import {
  PROPOSE_DECLARATION,
  PROPOSE_DESCRIPTION,
  proposeDeclarationArguments,
} from './proposals.ts';
import { fetchesPage, usesFormats } from './skills.ts';
import { SHOW_VIEW, SHOW_VIEW_DESCRIPTION, showViewArguments } from './views.ts';
import { scrubRecordRefs } from './sources.ts';
import {
  checkSuggestion,
  followEdit,
  suggestionInputSchema,
  type PageState,
  type StagedSuggestion,
} from './suggest-edits.ts';
import { toolDefinitions, type ToolRegistry } from './tools.ts';

export const LOAD_SKILL = 'load_skill';
export const SAVE_DOCUMENT = 'save_document';
export const EDIT_DOCUMENT = 'edit_document';
export const SUGGEST_EDITS = 'suggest_edits';
const suggestionPolicy = policy.content_optimization.suggestions;

export function documentLabel(number: number) {
  return `Document ${number}`;
}
export const DOCUMENT_RESULT = /^Document (\d+)\b/u;

export type SavedDocument = {
  number: number;
  kind: string;
  skillId: string;
  formatId: string | null;
  title: string;
  body: string;
};
type StagedDocument = { kind: string; skillId: string; payload: OutputPayload };

export type DocumentState = {
  skill: Skill | undefined;
  skillSource: string | null;
  formatId: string | null;
  documents: SavedDocument[];
  staged: Map<number, StagedDocument>;
  personIds: ReadonlySet<string>;
  pages: ReadonlyMap<number, PageState>;
  rules: ReadonlySet<string>;
  suggestions: StagedSuggestion[];
};
export type BuiltinOutcome = { ok: boolean; text: string; document?: number };

const optional = <T extends z.ZodType>(schema: T) => schema.nullish();
const documentNumber = z
  .number()
  .int()
  .positive()
  .describe('The document’s number from this chat’s document list.');

function schemas(catalog: SkillCatalog, bounds: OutputBounds) {
  const [firstSkill = '', ...skills] = [...catalog.skills.keys()];
  const formats = [...(catalog.formats?.keys() ?? [])];
  const [firstFormat, ...otherFormats] = formats;
  return {
    load: z.strictObject({
      skill_id: z
        .enum([firstSkill, ...skills])
        .describe('The methodology for the requested deliverable.'),
    }),
    save: z.strictObject({
      document: optional(
        documentNumber.describe(
          'The number of the document this replaces whole; omit it to save a new document.',
        ),
      ),
      title: z
        .string()
        .describe(`A descriptive title, at most ${bounds.output_title_max_chars} characters.`),
      body: z
        .string()
        .describe(
          `The whole document in Markdown, at most ${bounds.output_body_max_chars} characters.`,
        ),
      format_id: optional(
        firstFormat === undefined
          ? z.string()
          : z
              .enum([firstFormat, ...otherFormats])
              .describe('The content format, when the methodology uses formats.'),
      ),
      target_kind: optional(z.enum(policy.opportunity.actions.AGENT_TARGET_KINDS)),
      target: optional(z.string().describe('The page this document is for, when it has one.')),
    }),
    edit: z.strictObject({
      document: optional(
        documentNumber.describe(
          'The number of the document to change; needed when the chat has more than one.',
        ),
      ),
      edits: z
        .array(
          z.strictObject({
            old_string: z
              .string()
              .min(1)
              .describe('Exact text from the current document, matching once.'),
            new_string: z.string().describe('The replacement text; empty deletes old_string.'),
          }),
        )
        .min(1)
        .describe('Replacements applied in order; each sees the result of the ones before it.'),
      title: optional(z.string().describe('A new title, when the title changes.')),
    }),
    suggest: z.strictObject({
      document: optional(
        documentNumber.describe(
          'The number of the page document; needed when the chat has more than one.',
        ),
      ),
      suggestions: z
        .array(suggestionInputSchema)
        .min(1)
        .max(suggestionPolicy.max_per_call)
        .describe('Suggestions for the person to review; all are staged or none are.'),
    }),
  };
}

const LOAD_DESCRIPTION =
  'Load the methodology for a deliverable you were asked for (a document, plan or content). Call it before writing the deliverable; a question needs no methodology. Returns the method and the rules for saving.';
const SAVE_DESCRIPTION =
  'Save a whole document, after load_skill: omit document to add a new document to this chat, or give a document’s number to replace it whole. For a change to an existing document, prefer edit_document. It is saved together with your reply.';
const EDIT_DESCRIPTION =
  'Change one of this chat’s documents with exact replacements instead of rewriting it: each old_string must appear exactly once. All edits apply or none do. It is saved together with your reply.';
const SUGGEST_DESCRIPTION =
  'Propose changes to a page document for the person to apply or dismiss, instead of changing it: each names old_string (exact text matching once), an SEO field, or neither for the whole page, with new_string, or needs_input when a fact is missing. All are staged or none are. They are saved together with your reply.';

export function agentToolList(
  registry: ToolRegistry,
  catalog: SkillCatalog,
  bounds: OutputBounds,
): ConversationTool[] {
  const { load, save, edit, suggest } = schemas(catalog, bounds);
  const builtins = toolDefinitions([
    { name: LOAD_SKILL, description: LOAD_DESCRIPTION, arguments: load },
    { name: SAVE_DOCUMENT, description: SAVE_DESCRIPTION, arguments: save },
    { name: EDIT_DOCUMENT, description: EDIT_DESCRIPTION, arguments: edit },
    { name: SUGGEST_EDITS, description: SUGGEST_DESCRIPTION, arguments: suggest },
    {
      name: PROPOSE_CHANGE,
      description: PROPOSE_CHANGE_DESCRIPTION,
      arguments: proposeChangeArguments,
    },
    {
      name: PROPOSE_DECLARATION,
      description: PROPOSE_DESCRIPTION,
      arguments: proposeDeclarationArguments,
    },
    { name: SHOW_VIEW, description: SHOW_VIEW_DESCRIPTION, arguments: showViewArguments },
  ]).map((tool) => (tool.name === SAVE_DOCUMENT ? { ...tool, stream_input: true } : tool));
  return [...registry.catalog(), ...builtins].toSorted((a, b) => compareText(a.name, b.name));
}

const BUILTINS: ReadonlySet<string> = new Set([
  LOAD_SKILL,
  SAVE_DOCUMENT,
  EDIT_DOCUMENT,
  SUGGEST_EDITS,
  PROPOSE_CHANGE,
  PROPOSE_DECLARATION,
  SHOW_VIEW,
]);
export function isBuiltin(name: string) {
  return BUILTINS.has(name);
}

export function methodology(
  skill: Skill,
  state: Pick<DocumentState, 'formatId'>,
  bounds: OutputBounds,
) {
  const current = state.formatId
    ? `; this chat uses ${state.formatId} unless asked for another`
    : '';
  const rules = [
    fetchesPage(skill)
      ? `Propose changes to the page document with suggest_edits; change it directly with edit_document only when the person asks you to. It stays within ${bounds.output_body_max_chars} characters and is never saved whole.`
      : `Save the deliverable with save_document: a title of at most ${bounds.output_title_max_chars} characters and a Markdown body of at most ${bounds.output_body_max_chars} characters. Change an existing document with edit_document.`,
    usesFormats(skill)
      ? `Name its format in format_id, from the content formats in your instructions${current}.`
      : '',
  ];
  return [`Methodology: ${skill.id} (${skill.outputKind})`, skill.body, ...rules]
    .filter(Boolean)
    .join('\n\n');
}

export function loadSkill(
  catalog: SkillCatalog,
  state: DocumentState,
  input: unknown,
  bounds: OutputBounds,
): BuiltinOutcome {
  const parsed = schemas(catalog, bounds).load.safeParse(input);
  if (!parsed.success) return { ok: false, text: argumentProblem(parsed.error) };
  const skill = catalog.skills.get(parsed.data.skill_id);
  if (!skill)
    return { ok: false, text: `Set skill_id to one of: ${[...catalog.skills.keys()].join(', ')}.` };
  if (state.skill?.id === skill.id)
    return { ok: true, text: 'This methodology is already loaded. Apply it.' };
  state.skill = skill;
  state.skillSource = 'model';
  return { ok: true, text: methodology(skill, state, bounds) };
}

function numbers(state: DocumentState) {
  return [
    ...new Set([...state.documents.map((document) => document.number), ...state.staged.keys()]),
  ];
}
function current(state: DocumentState, number: number) {
  const staged = state.staged.get(number);
  const saved = state.documents.find((document) => document.number === number);
  if (staged)
    return {
      kind: staged.kind,
      skillId: staged.skillId,
      formatId: staged.payload.format_id ?? null,
      title: staged.payload.title,
      body: staged.payload.body,
      target_kind: staged.payload.target_kind ?? null,
      target: staged.payload.target ?? null,
    };
  return saved ? { ...saved, target_kind: null, target: null } : null;
}
function unknownDocument(state: DocumentState, number: number) {
  const known = numbers(state);
  return known.length
    ? `This chat has no ${documentLabel(number)}. Use one of: ${known.map(documentLabel).join(', ')}.`
    : 'This chat has no documents yet. Write one with save_document.';
}

function staged(
  state: DocumentState,
  number: number,
  document: Omit<StagedDocument, 'payload'> & { payload: unknown },
  bounds: OutputBounds,
  done: (title: string) => string,
): BuiltinOutcome {
  const checked = outputSchema(bounds).safeParse(document.payload);
  if (!checked.success)
    return {
      ok: false,
      text: `Give a nonblank title of at most ${bounds.output_title_max_chars} characters and a nonblank body of at most ${bounds.output_body_max_chars} characters.`,
    };
  state.staged.set(number, {
    kind: document.kind,
    skillId: document.skillId,
    payload: checked.data,
  });
  return {
    ok: true,
    document: number,
    text: `${documentLabel(number)}${done(checked.data.title)}`,
  };
}

const saved = (title: string) => ` saved ('${title}'). Reply now.`;
const sameTitle = (left: string, right: string) =>
  left.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase();
const TITLE_HEADING = /^\s*#[ \t]+([^\n]+?)[ \t]*(?:\n+|$)/u;

function withoutTitleHeading(title: string, body: string): string {
  let rest = body;
  for (let heading = TITLE_HEADING.exec(rest); heading; heading = TITLE_HEADING.exec(rest)) {
    if (!sameTitle(heading[1] ?? '', title)) break;
    rest = rest.slice(heading[0].length);
  }
  return rest.trim() ? rest : body;
}

function repeatedSave(state: DocumentState, requested: number | null | undefined, title: string) {
  const repeat =
    requested && state.staged.has(requested)
      ? requested
      : [...state.staged].find(([, { payload }]) => sameTitle(payload.title, title))?.[0];
  if (repeat === undefined) return null;
  return `${documentLabel(repeat)} was already saved in this turn and that save was kept. Change it with edit_document, or reply now.`;
}

export function saveDocument(
  catalog: SkillCatalog,
  state: DocumentState,
  input: unknown,
  bounds: OutputBounds,
): BuiltinOutcome {
  const { skill } = state;
  if (!skill)
    return {
      ok: false,
      text: 'Load the methodology with load_skill first, then save the document.',
    };
  if (fetchesPage(skill))
    return {
      ok: false,
      text: 'A page document is the live page CiteLadder fetched; it is never written whole. Change it with edit_document.',
    };
  const parsed = schemas(catalog, bounds).save.safeParse(input);
  if (!parsed.success) return { ok: false, text: argumentProblem(parsed.error) };
  const { document: requested, ...fields } = parsed.data;
  const existing = requested ? current(state, requested) : null;
  if (requested && !existing) return { ok: false, text: unknownDocument(state, requested) };
  if (existing && existing.kind !== skill.outputKind)
    return {
      ok: false,
      text: `${documentLabel(requested!)} is a “${existing.kind}” document and this methodology writes “${skill.outputKind}”. Omit document to save this as a new document, or load a “${existing.kind}” methodology to replace it.`,
    };
  const repeat = repeatedSave(state, requested, fields.title);
  if (repeat) return { ok: false, text: repeat };
  const number = requested ?? Math.max(0, ...numbers(state)) + 1;
  const formats = catalog.formats;
  const format = usesFormats(skill)
    ? (fields.format_id ?? existing?.formatId ?? state.formatId)
    : null;
  if (formats && usesFormats(skill) && !formats.has(format ?? ''))
    return { ok: false, text: `Set format_id to one of: ${[...formats.keys()].join(', ')}.` };
  return staged(
    state,
    number,
    {
      kind: skill.outputKind,
      skillId: existing?.skillId ?? skill.id,
      payload: {
        ...fields,
        format_id: format,
        title: scrubRecordRefs(fields.title, state.personIds),
        body: scrubRecordRefs(
          usesFormats(skill) ? fields.body : withoutTitleHeading(fields.title, fields.body),
          state.personIds,
        ),
      },
    },
    bounds,
    saved,
  );
}

function replaced(
  body: string,
  edits: { old_string: string; new_string: string }[],
): BuiltinOutcome {
  let text = body;
  for (const [index, edit] of edits.entries()) {
    const at = text.indexOf(edit.old_string);
    const label = edits.length > 1 ? `Edit ${index + 1}: ` : '';
    if (at < 0)
      return {
        ok: false,
        text: `${label}old_string is not in the current document. Copy it exactly, including whitespace and Markdown. No edits were applied.`,
      };
    if (text.includes(edit.old_string, at + 1))
      return {
        ok: false,
        text: `${label}old_string appears more than once. Include more surrounding text so it matches exactly once. No edits were applied.`,
      };
    text = text.slice(0, at) + edit.new_string + text.slice(at + edit.old_string.length);
  }
  return { ok: true, text };
}

function editLabel(count: number) {
  return count === 1 ? 'the edit' : `${count} edits`;
}

export function editDocument(
  catalog: SkillCatalog,
  state: DocumentState,
  input: unknown,
  bounds: OutputBounds,
): BuiltinOutcome {
  const known = numbers(state);
  const [only, ...others] = known;
  if (only === undefined)
    return { ok: false, text: 'This chat has no documents yet. Write one with save_document.' };
  const parsed = schemas(catalog, bounds).edit.safeParse(input);
  if (!parsed.success) return { ok: false, text: argumentProblem(parsed.error) };
  const number = parsed.data.document ?? (others.length === 0 ? only : null);
  if (number === null)
    return {
      ok: false,
      text: `Set document to the number of the document to change: one of ${known.map(documentLabel).join(', ')}.`,
    };
  const base = current(state, number);
  if (!base) return { ok: false, text: unknownDocument(state, number) };
  const result = replaced(base.body, parsed.data.edits);
  if (!result.ok) return result;
  const count = parsed.data.edits.length;
  const outcome = staged(
    state,
    number,
    {
      kind: base.kind,
      skillId: base.skillId,
      payload: {
        target_kind: base.target_kind,
        target: base.target,
        format_id: base.formatId,
        title: scrubRecordRefs(parsed.data.title ?? base.title, state.personIds),
        body: scrubRecordRefs(result.text, state.personIds),
      },
    },
    bounds,
    () =>
      `: applied ${editLabel(count)}; it is saved with your reply, and the app tells the person so. Now reply briefly; do not repeat the document or announce the save.`,
  );
  return outcome.ok ? followedBy(state, number, base.body, outcome) : outcome;
}

function followedBy(
  state: DocumentState,
  number: number,
  before: string,
  outcome: BuiltinOutcome,
): BuiltinOutcome {
  const body = state.staged.get(number)?.payload.body;
  const dropped = body ? followEdit(state.suggestions, number, before, body) : 0;
  if (!dropped) return outcome;
  const which = dropped === 1 ? 'one suggestion' : `${dropped} suggestions`;
  return {
    ...outcome,
    text: `${outcome.text} The edit changed the text of ${which} staged earlier in this turn, so it was dropped; suggest it again if it still applies.`,
  };
}

function pageFor(
  state: DocumentState,
  requested: number | null | undefined,
): { ok: false; text: string } | { ok: true; number: number; body: string; state: PageState } {
  const pages = [...state.pages.keys()];
  const [only, ...others] = pages;
  if (only === undefined)
    return {
      ok: false,
      text: 'Suggestions are for a page document, and this chat has none. Change other documents with edit_document.',
    };
  const number = requested ?? (others.length === 0 ? only : null);
  const page = number === null ? undefined : state.pages.get(number);
  if (number === null || !page)
    return {
      ok: false,
      text: `Set document to the number of a page document: one of ${pages.map(documentLabel).join(', ')}.`,
    };
  const saved = state.documents.find((document) => document.number === number);
  const body = state.staged.get(number)?.payload.body ?? saved?.body ?? '';
  return { ok: true, number, body, state: page };
}

export function suggestEdits(
  catalog: SkillCatalog,
  state: DocumentState,
  input: unknown,
  bounds: OutputBounds,
): BuiltinOutcome {
  const parsed = schemas(catalog, bounds).suggest.safeParse(input);
  if (!parsed.success) return { ok: false, text: argumentProblem(parsed.error) };
  const resolved = pageFor(state, parsed.data.document);
  if (!resolved.ok) return resolved;
  const { suggestions } = parsed.data;
  if (state.suggestions.length + suggestions.length > suggestionPolicy.max_per_turn)
    return {
      ok: false,
      text: `A turn stages at most ${suggestionPolicy.max_per_turn} suggestions. Keep the ones that matter most.`,
    };
  const accepted: StagedSuggestion[] = [];
  const scrub = (text: string) => scrubRecordRefs(text, state.personIds);
  const { number, body } = resolved;
  for (const [index, item] of suggestions.entries()) {
    const page = {
      number,
      body,
      state: resolved.state,
      rules: state.rules,
      staged: [...state.suggestions, ...accepted],
    };
    const checked = checkSuggestion(page, item, scrub);
    const label = suggestions.length > 1 ? `Suggestion ${index + 1}: ` : '';
    if (!checked.ok)
      return { ok: false, text: `${label}${checked.text} No suggestions were staged.` };
    accepted.push(checked.suggestion);
  }
  state.suggestions.push(...accepted);
  const count = accepted.length === 1 ? 'one suggestion' : `${accepted.length} suggestions`;
  return {
    ok: true,
    document: number,
    text: `${documentLabel(number)}: staged ${count} (${accepted.map((item) => item.id).join(', ')}); they are saved with your reply and shown beside the page for the person to apply. Now reply briefly; do not repeat them.`,
  };
}
