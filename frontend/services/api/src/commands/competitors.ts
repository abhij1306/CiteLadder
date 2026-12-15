import type { z } from 'zod';

import { flagCommonWords } from '../analysis/common-words.ts';
import type { Database } from '../db/database.ts';
import type { ProjectScope } from '../projects/brand-profile.ts';
import * as suggestions from '../projects/competitor-suggestions.ts';
import * as competitors from '../projects/competitors.ts';
import { permission, type Authorized } from './permission.ts';

export const COMPETITORS_WRITE = permission({ capability: 'write', scope: 'competitors:write' });
export type CompetitorWriter = Authorized<typeof COMPETITORS_WRITE>;

const scopeOf = (actor: CompetitorWriter, projectId: string): ProjectScope => ({
  workspaceId: actor.workspaceId,
  projectId,
});
async function flagged<T>(db: Database, scope: ProjectScope, saved: Promise<T>): Promise<T> {
  const result = await saved;
  await flagCommonWords(db, scope);
  return result;
}
const decisionOf = (actor: CompetitorWriter, projectId: string) => ({
  ...scopeOf(actor, projectId),
  userId: actor.userId,
});

export function addCompetitor(
  db: Database,
  actor: CompetitorWriter,
  projectId: string,
  input: z.output<typeof competitors.competitorCreate>,
) {
  const scope = scopeOf(actor, projectId);
  return flagged(db, scope, competitors.addCompetitor(db, scope, input));
}

export function updateCompetitor(
  db: Database,
  actor: CompetitorWriter,
  projectId: string,
  competitorId: string,
  input: z.output<typeof competitors.competitorUpdate>,
) {
  const scope = scopeOf(actor, projectId);
  return flagged(db, scope, competitors.updateCompetitor(db, scope, competitorId, input));
}

export function saveCompetitorList(
  db: Database,
  actor: CompetitorWriter,
  projectId: string,
  items: Parameters<typeof competitors.saveCompetitorList>[2],
) {
  const scope = scopeOf(actor, projectId);
  return flagged(db, scope, competitors.saveCompetitorList(db, scope, items));
}

export function removeCompetitor(
  db: Database,
  actor: CompetitorWriter,
  projectId: string,
  competitorId: string,
) {
  return competitors.removeCompetitor(db, scopeOf(actor, projectId), competitorId);
}

export function acceptSuggestion(
  db: Database,
  actor: CompetitorWriter,
  projectId: string,
  candidateId: string,
) {
  return flagged(
    db,
    scopeOf(actor, projectId),
    suggestions.acceptSuggestion(db, decisionOf(actor, projectId), candidateId),
  );
}

export function rejectSuggestion(
  db: Database,
  actor: CompetitorWriter,
  projectId: string,
  candidateId: string,
) {
  return suggestions.rejectSuggestion(db, decisionOf(actor, projectId), candidateId);
}
