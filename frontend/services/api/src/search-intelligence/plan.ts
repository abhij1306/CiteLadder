import { jsonObjects, record } from '../db/json.ts';
import { datasetKind, pageEstimateMicrousd } from './requests.ts';

export type ResearchPlan = Record<string, unknown>;

function pageCount(first: ResearchPlan) {
  const limit = Number(record(first.request).limit ?? 0);
  return limit > 0 ? Math.ceil(Number(first.requested_rows) / limit) : 1;
}

function pagesOf(first: ResearchPlan): ResearchPlan[] {
  const pages = pageCount(first);
  if (pages === 1) return [first];
  const request = record(first.request),
    size = Number(request.limit),
    rows = Number(first.requested_rows),
    kind = datasetKind(first.dataset_kind);
  return Array.from({ length: pages }, (_, page) => {
    const offset = page * size,
      limit = Math.min(rows - offset, size);
    return {
      ...first,
      page,
      request: { ...request, limit, offset },
      estimated_cost_usd: String(pageEstimateMicrousd(kind, limit) / 1e6),
    };
  });
}

export const plannedPages = (stored: unknown): ResearchPlan[] =>
  jsonObjects(stored, 'search_intelligence_runs.call_plan')
    .filter((entry) => entry.page === 0)
    .flatMap(pagesOf);
