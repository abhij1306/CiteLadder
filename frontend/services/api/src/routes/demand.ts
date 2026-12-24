import { latestDemand } from '../demand/reads.ts';
import { defineGetRoute } from './define.ts';
import { demandSnapshot } from './demand-contracts.ts';

const family = { family: 'demand', authorize: 'active-project' } as const;
const root = '/api/v1/projects/{project_id}/demand';
const projectPath = { project_id: { scalar: { kind: 'uuid' }, required: true } } as const;
export const demandRoutes = [
  defineGetRoute({
    ...family,
    path: `${root}/latest`,
    params: { path: projectPath, query: {} },
    response: demandSnapshot,
    async handle({ c, db }, { path }) {
      const w = c.get('workspace');
      return latestDemand(db, w.workspaceId, path.project_id);
    },
  }),
];
