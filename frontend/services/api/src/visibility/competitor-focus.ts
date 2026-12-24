import type { CompetitorFocus } from '@citeladder/contracts/visibility-competitor';
import { sql } from 'kysely';

import { policy } from '../config.ts';
import { citedDomain } from '../analysis/unresolved-sources.ts';
import type { Database } from '../db/database.ts';
import { scopedSelection } from './dashboard.ts';
import {
  citedAnswers,
  evidenceScope,
  frozenTopic,
  observedAt,
  selectedRuns,
  type RunSelection,
} from './selection.ts';

const limits = policy.visibility;

async function rosterEntry(db: Database, selection: RunSelection, name: string) {
  const found = await db
    .selectFrom('competitors')
    .select(['id', 'name'])
    .where('workspace_id', '=', selection.workspaceId)
    .where('project_id', '=', selection.projectId)
    .where('name', '=', name)
    .orderBy('created_at')
    .orderBy('id')
    .executeTakeFirst();
  return found ?? null;
}

export async function getCompetitorFocus(
  db: Database,
  selection: RunSelection,
  name: string,
): Promise<CompetitorFocus | null> {
  const competitor = await rosterEntry(db, selection, name);
  if (competitor === null) return null;
  const scoped = await scopedSelection(db, selection);
  const runs = selectedRuns(db, scoped).select('audit.id');
  const namedIn = (answer: 'ra.id' | 'citation.answer_id') => sql<boolean>`
    -- "is true" keeps the names a hashed list, read once for the selected runs.
    ((${sql.ref(answer)} in (select mention.analysis_id from competitor_mentions mention
      where mention.workspace_id = ${scoped.workspaceId}
        and mention.audit_id = any(array(${runs})) and mention.competitor_name = ${competitor.name}
    )) is true)`;
  const named = namedIn('ra.id');
  const cited = namedIn('citation.answer_id');
  const site = citedDomain('citation');
  const instead = sql<boolean>`(${named} and not ra.brand_mentioned)`;
  const [totals, sources, prompts] = await Promise.all([
    evidenceScope(db, scoped)
      .select(sql<number>`count(*) filter (where ${named})::int`.as('answers'))
      .executeTakeFirstOrThrow(),
    citedAnswers(db, scoped)
      .select([
        site.as('domain'),
        sql<number>`count(distinct citation.answer_id) filter (where ${cited})::int`.as('answers'),
        sql<number>`count(distinct citation.answer_id) filter (where ${cited} and citation.brand_mentioned)::int`.as(
          'answers_naming_you',
        ),
        sql<number>`(count(*) over ())::int`.as('total'),
      ])
      .where(site, '!=', '')
      .groupBy(site)
      .having(sql<boolean>`bool_or(${cited})`)
      .orderBy('answers', 'desc')
      .orderBy(site)
      .limit(limits.competitor_sources_limit)
      .execute(),
    evidenceScope(db, scoped)
      .select([
        sql<string | null>`snapshot.prompt_id`.as('prompt_id'),
        sql<string>`(array_agg(snapshot.text order by ${observedAt} desc, snapshot.id))[1]`.as(
          'prompt',
        ),
        sql<
          string | null
        >`(array_agg(${frozenTopic} order by ${observedAt} desc, snapshot.id))[1]`.as('topic'),
        sql<number>`count(distinct ra.logical_engine) filter (where ${instead})::int`.as('engines'),
        sql<number>`count(distinct ra.logical_engine)::int`.as('engines_answered'),
        sql<number>`(count(*) over ())::int`.as('total'),
      ])
      .groupBy(sql`snapshot.prompt_id, case when snapshot.prompt_id is null then snapshot.text end`)
      .having(sql<boolean>`bool_or(${instead})`)
      .orderBy('engines', 'desc')
      .orderBy('prompt')
      .limit(limits.competitor_named_instead_limit)
      .execute(),
  ]);
  return {
    competitor,
    answers: totals.answers,
    sources: sources.map(({ total: _total, ...row }) => row),
    sources_total: sources[0]?.total ?? 0,
    named_instead: prompts.map(({ total: _total, ...row }) => ({
      ...row,
      topic: row.topic || 'Untagged',
    })),
    named_instead_total: prompts[0]?.total ?? 0,
  };
}
