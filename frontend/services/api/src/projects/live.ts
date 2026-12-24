import { sql, type RawBuilder } from 'kysely';
import { parseUuid } from '../http/uuid.ts';

const ownedBy = (table: string) => (id: string) =>
  sql<string>`(select owned.project_id from ${sql.table(table)} as owned where owned.id = ${id})`;

type ProjectOf = (id: string) => RawBuilder<string>;

const PROJECT_RECORDS: Readonly<Record<string, ProjectOf>> = {
  project_id: (id) => sql<string>`${id}::uuid`,
  action_id: ownedBy('actions'),
  audit_id: ownedBy('audits'),
  chat_id: ownedBy('agent_chats'),
  crawl_id: ownedBy('site_crawls'),
  discovery_id: ownedBy('brand_discoveries'),
  execution_id: ownedBy('audit_tasks'),
  mapping_id: ownedBy('integration_property_mappings'),
  opportunity_id: ownedBy('opportunities'),
  prompt_id: (id) =>
    sql<string>`(select owned.project_id from prompts join prompt_sets as owned on owned.id = prompts.prompt_set_id where prompts.id = ${id})`,
  prompt_set_id: ownedBy('prompt_sets'),
  sync_run_id: ownedBy('integration_sync_runs'),
  topic_id: ownedBy('topics'),
};

export type ProjectRecord = { project: ProjectOf; id: string };

export function projectRecords(
  names: readonly string[],
  read: (name: string) => readonly string[],
): ProjectRecord[] {
  return names.flatMap((name) => {
    const project = Object.hasOwn(PROJECT_RECORDS, name) ? PROJECT_RECORDS[name] : undefined;
    if (project === undefined) return [];
    return read(name).flatMap((raw) => {
      const id = parseUuid(raw);
      return id === null ? [] : [{ project, id }];
    });
  });
}

export function anyProjectDeleted(records: readonly ProjectRecord[], workspaceColumn: string) {
  if (records.length === 0) return sql<boolean>`false`;
  const projects = sql.join(records.map(({ project, id }) => project(id)));
  return sql<boolean>`exists (select 1 from projects where projects.id in (${projects}) and projects.workspace_id = ${sql.ref(workspaceColumn)} and projects.deletion_requested_at is not null)`;
}

export function projectLive(projectColumn: string) {
  return sql<boolean>`not exists (select 1 from projects where projects.id = ${sql.ref(projectColumn)} and projects.deletion_requested_at is not null)`;
}
