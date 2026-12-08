import { sql } from 'kysely';

export function projectLive(projectColumn: string) {
  return sql<boolean>`not exists (select 1 from projects where projects.id = ${sql.ref(projectColumn)} and projects.deletion_requested_at is not null)`;
}
