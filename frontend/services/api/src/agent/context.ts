import { z } from 'zod';
import { currentInstructions } from './instructions.ts';
import type { Database } from '../db/database.ts';
import { jsonObject } from '../db/json.ts';
import { targetAgentContext } from '../opportunities/targets/registry.ts';
import { withContentRules } from '../page-documents/content-rules.ts';
import { statusView } from '../opportunities/action-status.ts';
import { authorize } from './access.ts';
import { actionScopes } from './action-scopes.ts';
import { agentPolicy, AgentError, type Scope, type Json } from './contracts.ts';
import { widen } from '../widen.ts';

const actionSchema = z
  .object({
    id: z.uuid(),
    target_label: z.string(),
    skill_id: z.string().nullable(),
    diagnosis: z.record(z.string(), z.json()),
  })
  .catchall(z.json());
const packageSchema = z.object({
  version: z.string(),
  brand_block: z.string().default(''),
  target_page_block: z.string().default(''),
  issue_block: z.string().default(''),
  related_site_block: z.string().default(''),
  sections: z.record(z.string(), z.json()).default({}),
  summary: z.record(z.string(), z.json()),
});
const approvedRefSchema = z.strictObject({
  message_id: z.uuid(),
  index: z.number().int().nonnegative(),
});
export type ApprovedRef = z.infer<typeof approvedRefSchema>;

const startedWriteSchema = z.object({
  attempt: z.number().int(),
  ordinal: z.number().int(),
  call_id: z.string(),
  tool: z.string(),
});
export type StartedWrite = z.infer<typeof startedWriteSchema>;

export const manifestSchema = z.object({
  version: z.string(),
  refs: z.record(z.string(), z.json()),
  package: packageSchema,
  action: actionSchema.nullable(),
  mentions: z.array(actionSchema),
  instructions: z.object({ revision: z.number().int(), text: z.string() }).nullable(),
  prompt_summary: z.record(z.string(), z.json()).optional(),
  workflow: z.object({ id: z.string(), format_id: z.string().nullable() }).optional(),
  approved: approvedRefSchema.optional(),
  started_writes: z.array(startedWriteSchema).optional(),
});
export type Manifest = z.infer<typeof manifestSchema>;
export type ContextPackage = Manifest['package'];
export type ContextReader = (
  db: Database,
  scope: Scope,
  refs: Record<string, Json>,
  request: string,
) => Promise<ContextPackage>;

export async function buildManifest(
  db: Database,
  scope: Scope,
  input: {
    refs: Record<string, Json>;
    request: string;
    actionId: string | null;
    mentionIds: string[];
  },
  context: ContextReader | ContextPackage,
): Promise<Manifest> {
  await authorize(db, scope);
  if (input.mentionIds.length > agentPolicy.mentions_max)
    throw new AgentError('agent_context_unavailable');
  const ids = [...new Set([...(input.actionId ? [input.actionId] : []), ...input.mentionIds])];
  const rows = ids.length
    ? await db
        .selectFrom('actions')
        .selectAll()
        .where('workspace_id', '=', scope.workspaceId)
        .where('project_id', '=', scope.projectId)
        .where('id', 'in', ids)
        .execute()
    : [];
  if (rows.length !== ids.length) throw new AgentError('agent_context_unavailable');
  const extras = new Map(
    await Promise.all(
      rows.map(async (row) => [row.id, await targetAgentContext(db, scope, row)] as const),
    ),
  );
  const actions = new Map(
    rows.map((row) => [
      row.id,
      actionSchema.parse({
        ...extras.get(row.id),
        id: row.id,
        target_label: row.target_label,
        ...statusView(row.effective_status),
        skill_id: row.skill_id,
        target_kind: row.target_kind,
        target_url: row.target_url,
        approach: row.approach,
        families: row.families,
        opportunity_snapshot_id: row.opportunity_snapshot_id,
        diagnosis: jsonObject(row.diagnosis, 'actions.diagnosis'),
      }),
    ]),
  );
  const { revision, text } = await currentInstructions(db, scope);
  const scoped = await actionScopes(db, scope, input.refs, input.actionId);
  const found = input.actionId ? actions.get(input.actionId) : undefined;
  const action = found ? { ...found, ...scoped.action } : null;
  const pack =
    typeof context === 'function' ? await context(db, scope, input.refs, input.request) : context;
  return manifestSchema.parse({
    version: agentPolicy.context_manifest_version,
    refs: input.refs,
    package: withContentRules(
      { ...pack, sections: { ...pack.sections, ...scoped.sections } },
      action,
    ),
    action,
    mentions: input.mentionIds.map((id) => actions.get(id)),
    instructions: revision === null ? null : { revision, text },
  });
}
type SuppliedManifest = {
  instructions: Manifest['instructions'];
  package: Manifest['package'];
  action: Manifest['action'];
  mentions: Manifest['mentions'];
  omissions: string[];
};
function optionalBackgroundKeys(manifest: Manifest) {
  const issueReference = manifest.refs.issue_group_reference;
  const selectedPage =
    manifest.refs.target_url ||
    manifest.refs.target_site_url_id ||
    (issueReference &&
      typeof issueReference === 'object' &&
      !Array.isArray(issueReference) &&
      issueReference.site_url_id);
  return selectedPage ? ['brand'] : ['target_page', 'brand'];
}
function trimOccurrences(
  supplied: SuppliedManifest,
  group: Record<string, Json>,
  over: () => boolean,
) {
  const occurrences = group.occurrences;
  const sample = group.sample;
  if (!Array.isArray(occurrences) || !sample || typeof sample !== 'object' || Array.isArray(sample))
    return;
  const selected = [...occurrences];
  const suppliedSample = widen<Record<string, Json>>({ ...sample });
  supplied.package.sections.issue_group = {
    ...group,
    occurrences: selected,
    sample: suppliedSample,
  };
  while (over() && selected.length) {
    selected.pop();
    suppliedSample.supplied_occurrences = selected.length;
    suppliedSample.complete = false;
    if (!supplied.omissions.includes('package.sections.issue_group.occurrences'))
      supplied.omissions.push('package.sections.issue_group.occurrences');
  }
}
function trimIssueGroup(supplied: SuppliedManifest, manifest: Manifest, over: () => boolean) {
  const group = supplied.package.sections.issue_group;
  if (!group || typeof group !== 'object' || Array.isArray(group)) return;
  for (const key of optionalBackgroundKeys(manifest)) {
    if (over() && Object.hasOwn(supplied.package.sections, key)) {
      delete supplied.package.sections[key];
      supplied.omissions.push(`package.sections.${key}`);
    }
  }
  trimOccurrences(supplied, group, over);
}
function dropSections(supplied: SuppliedManifest, over: () => boolean) {
  for (const key of Object.keys(supplied.package.sections).reverse()) {
    if (!over()) break;
    if (key === 'upstream_revision') continue;
    delete supplied.package.sections[key];
    supplied.omissions.push(`package.sections.${key}`);
  }
}
function dropBlocks(supplied: SuppliedManifest, over: () => boolean) {
  for (const key of [
    'related_site_block',
    'issue_block',
    'target_page_block',
    'brand_block',
  ] as const) {
    if (!over()) break;
    if (supplied.package[key]) {
      supplied.package[key] = '';
      supplied.omissions.push(`package.${key}`);
    }
  }
}
function dropMentions(supplied: SuppliedManifest, over: () => boolean) {
  while (over() && supplied.mentions.length) {
    const removed = supplied.mentions.pop()!;
    supplied.omissions.push(`mentioned_action:${removed.id}`);
  }
}
const MANIFEST_ONLY_SUMMARY_KEYS = [
  'provenance',
  'site_url_ids',
  'artifact_ids',
  'crawl_urls',
  'omissions',
] as const;

const CONTEXT_PAGE_OMISSIONS = new Set(['page_limit', 'character_budget', 'candidate_limit']);

const omissionSchema = z.object({ reason: z.string(), count: z.number().optional() });

function modelSummary(summary: Record<string, Json>): Record<string, Json> {
  const supplied = { ...summary };
  for (const key of MANIFEST_ONLY_SUMMARY_KEYS) delete supplied[key];
  const omissions = (Array.isArray(summary.omissions) ? summary.omissions : []).flatMap((item) => {
    const omission = omissionSchema.safeParse(item);
    return omission.success ? [omission.data] : [];
  });
  const omitted = omissions.reduce<number>(
    (total, { reason, count }) =>
      CONTEXT_PAGE_OMISSIONS.has(reason) && count !== undefined ? total + count : total,
    0,
  );
  if (omitted > 0) supplied.agent_context_pages_omitted = omitted;
  if (omissions.some(({ reason }) => reason === 'no_usable_crawl'))
    supplied.crawl_unavailable = true;
  return supplied;
}

export function suppliedManifest(
  manifest: Manifest,
  limit = agentPolicy.context_package_max_chars,
) {
  const omissions: string[] = [];
  const summary = modelSummary(manifest.package.summary);
  const supplied: SuppliedManifest = {
    instructions: manifest.instructions,
    package: { ...manifest.package, summary, sections: { ...manifest.package.sections } },
    action: manifest.action,
    mentions: [...manifest.mentions],
    omissions,
  };
  const over = () => JSON.stringify(supplied).length > limit;
  if (over() && Object.hasOwn(supplied.package.sections, 'related_site')) {
    delete supplied.package.sections.related_site;
    omissions.push('package.sections.related_site');
  }
  trimIssueGroup(supplied, manifest, over);
  dropSections(supplied, over);
  dropBlocks(supplied, over);
  dropMentions(supplied, over);
  if (over() && supplied.action) {
    omissions.push(`action.diagnosis:${supplied.action.id}`);
    supplied.action = { ...supplied.action, diagnosis: {} };
  }
  if (over()) {
    supplied.package.summary = { omissions: ['context_summary_size_limit'] };
    omissions.push('package.summary');
  }
  if (over()) throw new AgentError('context_size_limit');
  return {
    text: JSON.stringify(supplied),
    omissions,
    included: Object.keys(supplied.package.sections),
    citations: contextCitations(supplied),
  };
}
function contextCitations(manifest: Pick<Manifest, 'action' | 'mentions'>): Set<string> {
  return new Set(
    [manifest.action, ...manifest.mentions].flatMap((action) => {
      if (!action) return [];
      const happened = action.diagnosis.what_happened;
      const findings = Array.isArray(happened)
        ? happened.flatMap((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
            const id = z.uuid().safeParse(item.opportunity_id);
            return id.success ? [`citeladder://opportunity/${id.data}`] : [];
          })
        : [];
      return [`citeladder://action/${action.id}`, ...findings];
    }),
  );
}
