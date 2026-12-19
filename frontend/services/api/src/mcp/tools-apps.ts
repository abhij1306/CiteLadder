import { z } from 'zod';
import { analyticsSelectionSchema } from '@citeladder/contracts/mcp-app';
import { renderAnalytics } from './evidence-analytics.ts';
import { snapshot_id, project, projectScoped } from './tool-definitions.ts';

export const appTools = {
  render_visibility: projectScoped({
    title: 'Show AI visibility',
    description:
      "Show the user a compact visibility card, in clients that display apps: one run's overview, the brand mention rate over a window, or the top cited sources, with a link to CiteLadder. To reason over the numbers yourself, use the read tools.",
    schema: analyticsSelectionSchema.omit({ snapshot_id: true, cursor: true, limit: true }).extend({
      view: z
        .enum(['overview', 'trends', 'sources'])
        .default('overview')
        .describe('Which view to show; each other field says the views it applies to.'),
    }),
    read: ({ db, scope, origin }, args) =>
      renderAnalytics(db, scope, analyticsSelectionSchema.parse(args), origin),
  }),
  render_site_health: projectScoped({
    title: 'Show Site Health',
    description:
      'Show the user a compact Site Health card (scores and top issues) for the latest or a chosen snapshot, in clients that display apps, with a link to open it in CiteLadder. To reason over the data yourself, use read_site_health.',
    schema: z.strictObject({ ...project, snapshot_id }),
    read: ({ db, scope, origin }, args) =>
      renderAnalytics(
        db,
        scope,
        analyticsSelectionSchema.parse({ ...args, view: 'site_health' }),
        origin,
      ),
  }),
};
